//! Findings read from a statement's joins and conditions (see `sql::predicates`): counts
//! inflated by joins that can match several rows per row, and conditions no ordinary index
//! can serve. Their fixes are SQL-level (the rewritten statement, the index for the exact
//! expression); ORM advisors can replace them with the ORM's way.

use super::{Thresholds, finding};
use crate::capture::sql::predicates::{self, Hidden, Predicate};
use crate::capture::sql::shape::TableRef;
use crate::format::fmt_ms;
use crate::model::{CaptureFinding, CapturedStatement, FindingKind, FingerprintStat, FixHint, StatementKind, SuggestionSeverity, ValueProfile};

fn mysql(sql: &str) -> bool {
    sql.contains('`')
}

/// A table name as DDL needs it: quoted when it isn't plain lowercase.
fn quoted(table: &str, mysql: bool) -> String {
    if mysql {
        format!("`{table}`")
    } else if table.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
        table.to_string()
    } else {
        format!("\"{table}\"")
    }
}

/// `orders_tasks_associatedname_trgm`: the table and the expression's words, within
/// PostgreSQL's 63-byte limit.
fn index_name(table: &str, expr: &str, suffix: &str) -> String {
    let words: Vec<String> = expr
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty() && !w.chars().all(|c| c.is_ascii_digit()))
        .map(str::to_ascii_lowercase)
        .collect();
    let mut name = format!("{}_{}", table.to_ascii_lowercase(), words.join("_"));
    name.truncate(63 - suffix.len() - 1);
    format!("{}_{suffix}", name.trim_end_matches('_'))
}

// ───────────────────────────── row inflation ─────────────────────────────

pub fn row_inflation(stat: &FingerprintStat) -> Option<CaptureFinding> {
    if stat.kind != StatementKind::Select {
        return None;
    }
    let f = predicates::inflation(&stat.sample_sql)?;
    let main = f.main.alias.as_deref().unwrap_or(&f.main.name).to_string();
    let name = |t: &TableRef| match &t.alias {
        Some(a) if a != &t.name => format!("{} {a}", t.name),
        _ => t.name.clone(),
    };
    let many: Vec<String> = f.to_many().map(|j| format!("{} (`{}`)", name(&j.table), j.on)).collect();
    let unused: Vec<String> = f.joins.iter().filter(|j| j.outer && !j.used).map(|j| name(&j.table)).collect();
    let verb = if f.function == "count" { "counted" } else { "added" };
    let mut detail = format!(
        "`{}` runs over the joined rows, not over {table}: {} can match several rows for each {table} row, \
         and each {table} row is then {verb} once per match.",
        f.aggregate,
        list(&many),
        table = f.main.name,
    );
    if !unused.is_empty() {
        detail.push_str(&format!(
            " Nothing outside {} {} reads {}: {} only {} the result, and costs a join.",
            if unused.len() == 1 { "its" } else { "their" },
            if unused.len() == 1 { "ON clause" } else { "ON clauses" },
            if unused.len() == 1 { "it" } else { "them" },
            if unused.len() == 1 { "it" } else { "they" },
            if f.function == "count" { "inflates" } else { "changes" },
        ));
    }
    let mut text = String::new();
    if !unused.is_empty() {
        text.push_str(&format!("Drop the LEFT JOIN{} on {}. ", if unused.len() == 1 { "" } else { "s" }, list(&unused)));
    }
    let used_many: Vec<String> = f.to_many().filter(|j| !(j.outer && !j.used)).map(|j| name(&j.table)).collect();
    if !used_many.is_empty() {
        if f.function == "count" {
            text.push_str(&format!(
                "For {}, which the query does use, count each {main} row once (`COUNT(DISTINCT {main}.id)`), or move the \
                 condition into `EXISTS (SELECT 1 FROM … WHERE …)`, which filters without repeating rows.",
                list(&used_many)
            ));
        } else {
            text.push_str(&format!(
                "For {}, sum in a subquery grouped by the {main} key, then join that, so each value is added once.",
                list(&used_many)
            ));
        }
    }
    let mut out = finding(
        FindingKind::RowInflation,
        stat,
        SuggestionSeverity::Medium,
        format!("{} over joins that repeat rows", f.function.to_uppercase()),
        detail,
        stat.total_ms,
        stat.calls,
    );
    out.fix = Some(FixHint { orm: None, text: text.trim().to_string(), code: f.rewrite, ddl: None });
    Some(out)
}

fn list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

// ───────────────────────────── conditions no index can use ─────────────────────────────

/// The profile of a predicate's value in one run: sent by the SDK, or worked out from the
/// value itself when values were sent.
fn profile(p: &Predicate, s: &CapturedStatement) -> Option<ValueProfile> {
    let slot = p.slot?;
    if let Some(Some(vp)) = s.vp.get(slot.index) {
        return Some(vp.clone());
    }
    let hashed = s.params.len() == 1 && s.params[0].as_deref().is_some_and(|v| v.starts_with('#'));
    let value = s.params.get(slot.param)?.as_deref().filter(|_| !hashed)?;
    let start = value.starts_with('%') || value.starts_with('_');
    let end = value.len() > 1 && (value.ends_with('%') || value.ends_with('_'));
    Some(ValueProfile {
        t: "text".into(),
        w: match (start, end) {
            (true, true) => Some("both".into()),
            (true, false) => Some("start".into()),
            (false, true) => Some("end".into()),
            _ => None,
        },
        ..Default::default()
    })
}

struct Seen {
    p: Predicate,
    hidden: Hidden,
    /// Runs whose pattern started with a wildcard, of the runs looked at.
    leading: usize,
    runs: usize,
}

pub fn non_sargable(stat: &FingerprintStat, statements: &[CapturedStatement], t: &Thresholds) -> Option<CaptureFinding> {
    if !matches!(stat.kind, StatementKind::Select | StatementKind::Update | StatementKind::Delete) {
        return None;
    }
    let runs: Vec<&CapturedStatement> = statements.iter().filter(|s| s.fingerprint == stat.fingerprint).collect();
    let typical = if stat.calls >= 20 { stat.p95_ms } else { stat.max_ms };
    let slow = typical >= t.slow_ms;
    let seen: Vec<Seen> = predicates::predicates(&stat.sample_sql)
        .into_iter()
        .filter_map(|p| {
            let leading = runs.iter().filter(|s| profile(&p, s).is_some_and(|v| v.leading_wildcard())).count();
            let hidden = p.hidden(leading > 0)?;
            // A leading wildcard defeats any B-tree index whatever the table; the others only
            // matter when the statement is slow (an expression index may already exist).
            (hidden == Hidden::LeadingWildcard || slow).then_some(Seen { p, hidden, leading, runs: runs.len() })
        })
        .collect();
    if seen.is_empty() {
        return None;
    }
    let my = mysql(&stat.sample_sql);
    let severity = if typical >= t.slow_ms * 10.0 {
        SuggestionSeverity::High
    } else if slow {
        SuggestionSeverity::Medium
    } else {
        SuggestionSeverity::Low
    };
    let mut details = Vec::new();
    let mut fixes = Vec::new();
    let mut ddl = Vec::new();
    for s in &seen {
        let (d, f, x) = explain(s, my);
        details.push(d);
        fixes.push(f);
        ddl.extend(x);
    }
    let timing = if slow { format!(" It takes {} (your limit is {}).", fmt_ms(typical), fmt_ms(t.slow_ms)) } else { String::new() };
    let mut out = finding(
        FindingKind::NonSargable,
        stat,
        severity,
        if seen.len() == 1 { "A condition no index can use".into() } else { format!("{} conditions no index can use", seen.len()) },
        format!("{}{timing}", details.join(" ")),
        if slow { stat.total_ms } else { 0.0 },
        stat.calls,
    );
    ddl.dedup();
    out.fix = Some(FixHint { orm: None, text: fixes.join(" "), code: None, ddl: (!ddl.is_empty()).then(|| ddl.join(";\n")) });
    Some(out)
}

/// What one condition does, how to fix it, and the DDL, if one index fixes it.
fn explain(s: &Seen, my: bool) -> (String, String, Vec<String>) {
    let p = &s.p;
    let table = p.table.as_ref().map(|t| t.name.as_str());
    let on = table.map(|t| format!(" of {t}")).unwrap_or_default();
    let cond = format!("`{} {} …`", p.expr, p.op.to_uppercase());
    let wrapped = p.json || p.function.is_some();
    let target = if wrapped { format!("(({}))", p.index_expr) } else { format!("({})", p.index_expr) };
    let trgm = |t: &str| {
        let col = if wrapped { format!("(({}) gin_trgm_ops)", p.index_expr) } else { format!("({} gin_trgm_ops)", p.index_expr) };
        vec![
            "CREATE EXTENSION IF NOT EXISTS pg_trgm".to_string(),
            format!("CREATE INDEX CONCURRENTLY {} ON {} USING gin {col}", index_name(t, &p.index_expr, "trgm"), quoted(t, false)),
        ]
    };
    match s.hidden {
        Hidden::LeadingWildcard => {
            let how = match (s.leading, p.literal.is_some()) {
                (_, true) => "with a pattern that starts with a wildcard".to_string(),
                (n, false) if n == s.runs => "with patterns that start with a wildcard (`%…`) every time".to_string(),
                (n, false) => format!("with a pattern that starts with a wildcard in {n} of {} runs", s.runs),
            };
            let detail = format!(
                "{cond} searches {how}: an index finds values by how they start, so the database reads every row{on} and tests each one."
            );
            match (my, table) {
                (false, Some(t)) => (
                    detail,
                    "A trigram index (the pg_trgm extension) serves patterns with wildcards anywhere, ILIKE included: create it with a migration (CONCURRENTLY keeps the table writable while it builds).".into(),
                    trgm(t),
                ),
                (false, None) => (detail, "A trigram index (pg_trgm) on that expression serves patterns with wildcards anywhere.".into(), vec![]),
                (true, _) => (
                    detail,
                    "MySQL can't index a pattern that starts with a wildcard. Search by prefix (`LIKE 'term%'`) where the feature allows, or use a FULLTEXT index with `MATCH … AGAINST` for word search.".into(),
                    vec![],
                ),
            }
        }
        Hidden::CaseInsensitive => {
            let detail = format!("{cond} compares without case: an ordinary index{on} on {} can't serve it.", p.expr);
            match table {
                Some(t) => (detail, "A trigram index (pg_trgm) serves ILIKE; for exact case-insensitive matches, `lower(…) = lower($1)` with an index on `lower(…)` is smaller.".into(), trgm(t)),
                None => (detail, "Index the expression with a trigram index (pg_trgm).".into(), vec![]),
            }
        }
        Hidden::JsonPath => {
            let detail = format!("{cond} compares a value inside a JSON document: an index on the column doesn't help, only one on this expression does.");
            match (my, table) {
                (false, Some(t)) => (
                    detail,
                    "Index the expression itself (keep it exactly as the query writes it, so the planner matches them).".into(),
                    vec![format!("CREATE INDEX CONCURRENTLY {} ON {} {target}", index_name(t, &p.index_expr, "idx"), quoted(t, false))],
                ),
                (true, _) => (
                    detail,
                    "Add a generated column for the value (`ADD COLUMN x VARCHAR(255) AS (doc->>'$.path') STORED`), index it, and query the column.".into(),
                    vec![],
                ),
                (false, None) => (detail, "Index the expression itself.".into(), vec![]),
            }
        }
        Hidden::Function => {
            let f = p.function.as_deref().unwrap_or("a function");
            let detail = format!("{cond} applies {f}() to the column, so its index can't be used: the database computes {f}() for every row{on}.");
            let advice = if matches!(f, "date" | "year" | "month" | "day" | "date_trunc" | "date_format" | "extract" | "to_char") {
                "Compare the column itself with a range (`col >= $1 AND col < $2`), which its index serves; or index the expression."
            } else {
                "Index the expression exactly as the query writes it, or store the value already transformed."
            };
            let ddl = table
                .map(|t| {
                    let concurrently = if my { "" } else { "CONCURRENTLY " };
                    vec![format!("CREATE INDEX {concurrently}{} ON {} {target}", index_name(t, &p.index_expr, "idx"), quoted(t, my))]
                })
                .unwrap_or_default();
            (detail, advice.into(), ddl)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::detect::stats;

    fn run(sql: &str, ms: f64, vp: Vec<Option<ValueProfile>>) -> CapturedStatement {
        let mut s = crate::capture::detect::tests::stmt(0.0, &crate::fingerprint::query_fp(sql), sql, 0.0);
        s.duration_ms = ms;
        s.vp = vp;
        s.params = vec![Some("#hash".into())];
        s
    }

    fn text(w: Option<&str>) -> Option<ValueProfile> {
        Some(ValueProfile { t: "text".into(), len: Some(32), w: w.map(String::from), ..Default::default() })
    }

    const REPORTED: &str = "SELECT COUNT(*) as count FROM orders o INNER JOIN stores s ON s.id = o.store_id LEFT JOIN addresses da ON da.order_id = o.id AND da.type = ? LEFT JOIN contacts c ON c.order_id = o.id WHERE ( o.last_updated_at > NOW() - INTERVAL '? months') AND status >= $1 AND ((o.tasks->0->>'associatedName') ILIKE $2)";

    #[test]
    fn the_reported_count_is_inflated_and_its_search_unindexable() {
        let statements = vec![run(REPORTED, 7.5, vec![text(None), Some(ValueProfile { t: "int".into(), ..Default::default() }), text(Some("both"))])];
        let stat = &stats::fingerprints(&statements)[0];

        let f = row_inflation(stat).expect("inflation");
        assert!(f.detail.contains("addresses da (`da.order_id = o.id AND da.type = ?`) and contacts c (`c.order_id = o.id`)"), "{}", f.detail);
        let fix = f.fix.unwrap();
        assert_eq!(fix.text, "Drop the LEFT JOINs on addresses da and contacts c.");
        assert!(!fix.code.unwrap().contains("LEFT JOIN"));

        let n = non_sargable(stat, &statements, &Thresholds::default()).expect("non-sargable");
        assert_eq!(n.severity, SuggestionSeverity::Low, "fast, but a leading wildcard anyway");
        assert!(n.detail.starts_with("`o.tasks->0->>'associatedName' ILIKE …` searches with patterns that start with a wildcard (`%…`) every time"), "{}", n.detail);
        assert_eq!(
            n.fix.unwrap().ddl.unwrap(),
            "CREATE EXTENSION IF NOT EXISTS pg_trgm;\nCREATE INDEX CONCURRENTLY orders_tasks_associatedname_trgm ON orders USING gin ((tasks->0->>'associatedName') gin_trgm_ops)"
        );
    }

    #[test]
    fn prefix_searches_and_fast_function_conditions_are_fine() {
        let prefix = vec![run("SELECT * FROM users WHERE name LIKE $1", 2.0, vec![text(Some("end"))])];
        assert!(non_sargable(&stats::fingerprints(&prefix)[0], &prefix, &Thresholds::default()).is_none());
        let lower = "SELECT * FROM `users` WHERE LOWER(`email`) = ?";
        let fast = vec![run(lower, 2.0, vec![text(None)])];
        assert!(non_sargable(&stats::fingerprints(&fast)[0], &fast, &Thresholds::default()).is_none());
        let slow = vec![run(lower, 450.0, vec![text(None)])];
        let f = non_sargable(&stats::fingerprints(&slow)[0], &slow, &Thresholds::default()).expect("slow");
        assert_eq!(f.severity, SuggestionSeverity::Medium);
        assert_eq!(f.fix.unwrap().ddl.unwrap(), "CREATE INDEX users_lower_email_idx ON `users` ((LOWER(`email`)))");
    }

    #[test]
    fn values_sent_in_full_are_profiled_here() {
        let mut s = run("SELECT * FROM users WHERE name ILIKE $1", 2.0, vec![]);
        s.params = vec![Some("%ada%".into())];
        let statements = vec![s];
        let f = non_sargable(&stats::fingerprints(&statements)[0], &statements, &Thresholds::default()).expect("leading");
        assert!(f.detail.contains("every time"));
    }
}
