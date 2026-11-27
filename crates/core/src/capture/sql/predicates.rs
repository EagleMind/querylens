//! What a statement's joins and conditions do to the work the database must do, read from
//! its tokens (see [`shape`]): aggregates over joins that can match several rows per row
//! (each row then counts once per match), and conditions no ordinary index can serve.
//! Expressions are quoted back as written, so fixes can name them. Not a parser: patterns
//! that hold for the SQL ORMs and people write. Pure.

use super::shape::{self, Lexed, TableRef, Tok};
use crate::model::StatementKind;

/// Keywords that end a FROM item's ON condition at the top level.
const CLAUSE_ENDS: &[&str] = &[
    "join", "left", "right", "inner", "full", "cross", "natural", "where", "group", "order", "limit", "having", "union",
    "offset", "fetch", "window", "for", "returning",
];

/// Functions that hide a column from its index when applied to it in a condition.
const INDEX_HIDING: &[&str] = &[
    "lower", "upper", "date", "year", "month", "day", "trim", "ltrim", "rtrim", "coalesce", "ifnull", "to_char",
    "date_trunc", "date_format", "extract", "unaccent", "concat", "substring", "substr", "left", "right", "cast", "abs",
    "round", "floor", "length", "char_length",
];

struct Statement {
    chars: Vec<char>,
    lexed: Vec<Lexed>,
    toks: Vec<Tok>,
    /// Parenthesis depth before each token.
    depth: Vec<i32>,
}

impl Statement {
    fn of(sql: &str) -> Self {
        let lexed = shape::lex(sql);
        let toks: Vec<Tok> = lexed.iter().map(|l| l.tok.clone()).collect();
        let mut depth = Vec::with_capacity(toks.len());
        let mut d = 0;
        for t in &toks {
            if matches!(t, Tok::Punct(')')) {
                d -= 1;
            }
            depth.push(d);
            if matches!(t, Tok::Punct('(')) {
                d += 1;
            }
        }
        Self { chars: sql.chars().collect(), lexed, toks, depth }
    }

    /// The source text of tokens `from..=to`.
    fn text(&self, from: usize, to: usize) -> String {
        let (a, b) = (self.lexed[from].start, self.lexed[to].end);
        self.chars[a..b.min(self.chars.len())].iter().collect()
    }

    fn tok_text(&self, i: usize) -> String {
        self.text(i, i)
    }

    /// The `)` closing the `(` at `open`.
    fn closing(&self, open: usize) -> Option<usize> {
        let d = self.depth[open];
        (open + 1..self.toks.len()).find(|&j| matches!(self.toks[j], Tok::Punct(')')) && self.depth[j] == d)
    }

    /// The `(` opening the `)` at `close`.
    fn opening(&self, close: usize) -> Option<usize> {
        let d = self.depth[close];
        (0..close).rev().find(|&j| matches!(self.toks[j], Tok::Punct('(')) && self.depth[j] == d)
    }

    fn top_kw(&self, kw: &str, from: usize) -> Option<usize> {
        (from..self.toks.len()).find(|&j| self.depth[j] == 0 && self.toks[j].is_kw(kw))
    }

    /// A `?`, `?n` or `$n`: a value slot, as SDKs number them for value profiles.
    fn is_slot(&self, i: usize) -> bool {
        matches!(self.toks[i], Tok::Value) && matches!(self.chars.get(self.lexed[i].start), Some('?' | '$'))
    }

    /// The slot's position among the statement's slots, and the bound parameter it reads
    /// (`$2` → 1; `?` → the count of bare `?` before it).
    fn slot(&self, i: usize) -> Option<Slot> {
        if !self.is_slot(i) {
            return None;
        }
        let index = (0..i).filter(|&j| self.is_slot(j)).count();
        let text = self.tok_text(i);
        let number: Option<usize> = text[1..].parse().ok();
        let param = match number {
            Some(n) if n >= 1 => n - 1,
            _ => (0..i).filter(|&j| self.is_slot(j) && self.tok_text(j) == "?").count(),
        };
        Some(Slot { index, param })
    }
}

/// A `?` / `$n` in the statement: its place among the statement's slots (value profiles are
/// in that order) and the bound parameter it stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Slot {
    pub index: usize,
    pub param: usize,
}

fn id_like(column: &str) -> bool {
    column.eq_ignore_ascii_case("id") || column.eq_ignore_ascii_case("_id")
}

// ───────────────────────────── joins under an aggregate ─────────────────────────────

/// One JOIN of the outer query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Join {
    pub table: TableRef,
    /// LEFT / RIGHT / FULL: rows without a match are kept, so dropping the join (when nothing
    /// else uses it) doesn't change which rows there are.
    pub outer: bool,
    /// The ON condition, as written.
    pub on: String,
    /// `Some(true)`: it can match several rows per row (it joins on its own foreign key, as
    /// `x.order_id = o.id`); `Some(false)`: at most one (on its own `id`); `None`: unknown.
    pub to_many: Option<bool>,
    /// Something outside its ON clause reads it (the select list, WHERE, another join…).
    pub used: bool,
    /// The whole JOIN clause, as written, and its token range.
    pub clause: String,
    range: (usize, usize),
}

/// An aggregate of the outer query that counts or sums joined rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inflation {
    /// `COUNT(*)`, as written.
    pub aggregate: String,
    /// `count` or `sum`.
    pub function: String,
    pub main: TableRef,
    pub joins: Vec<Join>,
    /// The statement with the unused outer joins dropped and, when joins that can match
    /// several rows remain, `COUNT(DISTINCT <main>.id)`: the count it means. `None` for SUM.
    pub rewrite: Option<String>,
}

impl Inflation {
    pub fn to_many(&self) -> impl Iterator<Item = &Join> {
        self.joins.iter().filter(|j| j.to_many == Some(true))
    }
}

/// COUNT or SUM (not DISTINCT, no GROUP BY) in a SELECT that joins a table which can match
/// several rows per row. `None` when the statement has no such join.
pub fn inflation(sql: &str) -> Option<Inflation> {
    if shape::kind(sql) != StatementKind::Select {
        return None;
    }
    let s = Statement::of(sql);
    let select = s.top_kw("select", 0)?;
    let from = s.top_kw("from", select)?;
    if s.top_kw("group", from).is_some() {
        return None;
    }
    // The aggregate in the select list.
    let (func_at, close) = (select + 1..from).find_map(|j| {
        let name = s.toks[j].ident().or(match &s.toks[j] {
            Tok::Word { text, quoted: false } => Some(text.as_str()),
            _ => None,
        })?;
        let f = name.to_ascii_lowercase();
        let open = j + 1;
        if (f == "count" || f == "sum") && s.depth[j] == 0 && matches!(s.toks.get(open), Some(Tok::Punct('('))) {
            let distinct = s.toks.get(open + 1).is_some_and(|t| t.is_kw("distinct"));
            return (!distinct).then_some((j, s.closing(open)?));
        }
        None
    })?;
    let function = s.tok_text(func_at).to_ascii_lowercase();
    let (main, mut i) = shape::table_ref(&s.toks, from + 1, false)?;

    let mut joins = Vec::new();
    while i < s.toks.len() {
        if !(s.depth[i] == 0 && s.toks[i].is_kw("join")) {
            if s.depth[i] == 0 && (s.toks[i].is_kw("where") || s.toks[i].is_kw("order") || s.toks[i].is_kw("limit")) {
                break;
            }
            i += 1;
            continue;
        }
        // The clause starts at its LEFT / INNER / … keywords.
        let mut start = i;
        let mut outer = false;
        while start > 0 && ["left", "right", "full", "inner", "outer", "cross", "natural"].iter().any(|k| s.toks[start - 1].is_kw(k)) {
            start -= 1;
            outer |= ["left", "right", "full"].iter().any(|k| s.toks[start].is_kw(k));
        }
        let Some((table, after)) = shape::table_ref(&s.toks, i + 1, false) else { break };
        let mut end = after;
        let mut on = String::new();
        let mut equalities = Vec::new();
        if s.toks.get(after).is_some_and(|t| t.is_kw("on")) {
            end = (after + 1..s.toks.len())
                .find(|&j| s.depth[j] == 0 && CLAUSE_ENDS.iter().any(|k| s.toks[j].is_kw(k)))
                .unwrap_or(s.toks.len());
            if end > after + 1 {
                on = s.text(after + 1, end - 1).trim().to_string();
            }
            let mut j = after + 1;
            while j < end {
                if let Some((q1, c1, next)) = shape::column_ref(&s.toks, j)
                    && matches!(s.toks.get(next), Some(Tok::Op(op)) if op == "=")
                    && let Some((q2, c2, after2)) = shape::column_ref(&s.toks, next + 1)
                {
                    equalities.push((q1, c1, q2, c2));
                    j = after2;
                    continue;
                }
                j += 1;
            }
        }
        let mine = |q: &Option<String>| q.as_deref().is_some_and(|q| table.answers_to(q));
        let mut to_many = None;
        for (q1, c1, q2, c2) in &equalities {
            let (joined, other) = match (mine(q1), mine(q2)) {
                (true, false) => (c1, c2),
                (false, true) => (c2, c1),
                _ => continue,
            };
            if id_like(joined) {
                to_many = Some(false);
                break;
            }
            if id_like(other) {
                to_many = Some(true);
            }
        }
        joins.push(Join { table, outer, on, to_many, used: false, clause: s.text(start, end - 1).trim().to_string(), range: (start, end) });
        i = end;
    }
    if !joins.iter().any(|j| j.to_many == Some(true)) {
        return None;
    }
    // Used: its name or alias qualifies a column outside its own clause.
    for join in &mut joins {
        let (a, b) = join.range;
        let table = join.table.clone();
        join.used = (0..s.toks.len()).any(|j| {
            (j < a || j >= b)
                && s.toks[j].ident().is_some_and(|q| table.answers_to(q))
                && matches!(s.toks.get(j + 1), Some(Tok::Punct('.')))
        });
    }

    let rewrite = (function == "count").then(|| {
        let dropped: Vec<(usize, usize)> = joins.iter().filter(|j| j.outer && !j.used).map(|j| j.range).collect();
        let keeps_many = joins.iter().any(|j| j.to_many == Some(true) && !(j.outer && !j.used));
        let key = format!("{}.id", main.alias.as_deref().unwrap_or(&main.name));
        // Edits as (from, to, replacement) over `chars`, in order.
        let mut edits: Vec<(usize, usize, String)> = Vec::new();
        if keeps_many {
            edits.push((s.lexed[func_at + 1].end, s.lexed[close].start, format!("DISTINCT {key}")));
        }
        for (a, b) in dropped {
            // From the whitespace before the clause to its end: the next clause keeps its own.
            let mut from = s.lexed[a].start;
            while from > 0 && s.chars[from - 1].is_whitespace() {
                from -= 1;
            }
            let mut to = if b < s.lexed.len() { s.lexed[b].start } else { s.chars.len() };
            while to > from && s.chars[to - 1].is_whitespace() {
                to -= 1;
            }
            edits.push((from, to, String::new()));
        }
        edits.sort_by_key(|e| e.0);
        let mut out = String::new();
        let mut cursor = 0;
        for (from, to, with) in edits {
            out.extend(&s.chars[cursor..from.max(cursor)]);
            out.push_str(&with);
            cursor = cursor.max(to);
        }
        out.extend(&s.chars[cursor..]);
        out
    });
    Some(Inflation { aggregate: s.text(func_at, close), function, main, joins, rewrite })
}

// ───────────────────────────── conditions no index can serve ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hidden {
    /// LIKE / ILIKE whose pattern starts with a wildcard (known from a literal, or from the
    /// value's profile): the matches can be anywhere in the index.
    LeadingWildcard,
    /// ILIKE: case-insensitive, so a plain B-tree index on the column doesn't apply.
    CaseInsensitive,
    /// A function applied to the column (`lower(email) = $1`).
    Function,
    /// A JSON path applied to the column (`data->>'kind' = $1`).
    JsonPath,
}

/// A condition comparing an expression with a value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Predicate {
    /// The compared expression, as written: `(o.tasks->0->>'associatedName')` → without the
    /// outer parentheses.
    pub expr: String,
    /// The same, without table qualifiers: what an index on the table is declared with.
    pub index_expr: String,
    /// The table it reads, when its qualifiers (or the only table) say so.
    pub table: Option<TableRef>,
    /// `LIKE`, `ILIKE`, `=`, `>=`…, as written.
    pub op: String,
    /// The value compared with: a slot, or a literal pattern as written.
    pub slot: Option<Slot>,
    pub literal: Option<String>,
    /// What the expression is: a plain column, a JSON path, a function call.
    pub json: bool,
    pub function: Option<String>,
}

impl Predicate {
    pub fn like(&self) -> bool {
        self.op.eq_ignore_ascii_case("like") || self.op.eq_ignore_ascii_case("ilike")
    }

    /// What keeps an index from serving it, given whether the pattern starts with a
    /// wildcard (`None`: unknown).
    pub fn hidden(&self, leading_wildcard: bool) -> Option<Hidden> {
        let literal_leading = self.literal.as_deref().is_some_and(|l| l.starts_with("'%") || l.starts_with("'_"));
        if self.like() && (leading_wildcard || literal_leading) {
            Some(Hidden::LeadingWildcard)
        } else if self.op.eq_ignore_ascii_case("ilike") {
            Some(Hidden::CaseInsensitive)
        } else if self.json {
            Some(Hidden::JsonPath)
        } else if self.function.is_some() {
            Some(Hidden::Function)
        } else {
            None
        }
    }
}

/// Where the expression compared by the operator at `op` starts, walking back over a
/// column, a JSON path or a function call. `None` when it isn't one of those.
fn operand_start(s: &Statement, op: usize) -> Option<usize> {
    let prev = op.checked_sub(1)?;
    if matches!(s.toks[prev], Tok::Punct(')')) {
        let open = s.opening(prev)?;
        // A function call: its name precedes the parenthesis.
        if let Some(name) = open.checked_sub(1).filter(|&n| matches!(&s.toks[n], Tok::Word { quoted: false, .. })) {
            let w = s.tok_text(name).to_ascii_lowercase();
            if INDEX_HIDING.contains(&w.as_str()) {
                return Some(name);
            }
            if s.toks[name].ident().is_some() {
                return None;
            }
        }
        return Some(open);
    }
    let mut j = prev;
    loop {
        let ok = match &s.toks[j] {
            Tok::Word { .. } => s.toks[j].ident().is_some(),
            Tok::Punct('.' | '-' | '#') => true,
            Tok::Op(o) => o == ">" || o == ">>",
            // A JSON path's key or index, right after an arrow.
            Tok::Value => j > 0 && matches!(&s.toks[j - 1], Tok::Op(o) if o == ">" || o == ">>"),
            _ => false,
        };
        if !ok {
            j += 1;
            break;
        }
        if j == 0 {
            break;
        }
        j -= 1;
    }
    (j <= prev && s.toks[j].ident().is_some()).then_some(j)
}

/// Every comparison of an expression with a value that an index might not serve: LIKE and
/// ILIKE on anything, and `=` / `<` / … on a JSON path or a function of a column.
pub fn predicates(sql: &str) -> Vec<Predicate> {
    let s = Statement::of(sql);
    let refs = shape::tables(sql);
    let mut out = Vec::new();
    for op in 1..s.toks.len() {
        let like = s.toks[op].is_kw("like") || s.toks[op].is_kw("ilike");
        let compare = matches!(&s.toks[op], Tok::Op(o) if ["=", "<", ">", "<=", ">=", "<>", "!="].contains(&o.as_str()));
        if !like && !compare {
            continue;
        }
        // The value: a slot or literal, possibly wrapped (`lower($1)`) or built (`'%' || $1 || '%'`).
        let mut v = op + 1;
        while s.toks.get(v).is_some_and(|t| matches!(t, Tok::Punct('(')) || matches!(t, Tok::Word { quoted: false, .. })) && v < op + 4 {
            v += 1;
        }
        if !matches!(s.toks.get(v), Some(Tok::Value)) {
            continue;
        }
        let (slot, literal) = match s.slot(v) {
            Some(slot) => (Some(slot), None),
            None => (None, Some(s.tok_text(v))),
        };
        let Some(start) = operand_start(&s, op) else { continue };
        let mut from = start;
        let mut to = op - 1;
        // `(expr)`: the expression inside.
        while matches!(s.toks[from], Tok::Punct('(')) && s.closing(from) == Some(to) {
            from += 1;
            to -= 1;
        }
        if from > to {
            continue;
        }
        let expr = s.text(from, to);
        let json = (from..to).any(|j| matches!(s.toks[j], Tok::Punct('-' | '#')) && matches!(&s.toks[j + 1], Tok::Op(o) if o == ">" || o == ">>"));
        let function = matches!(&s.toks[from], Tok::Word { quoted: false, .. })
            .then(|| s.tok_text(from).to_ascii_lowercase())
            .filter(|f| INDEX_HIDING.contains(&f.as_str()) && matches!(s.toks.get(from + 1), Some(Tok::Punct('('))));
        if !like && !json && function.is_none() {
            continue;
        }
        // Qualifiers: `o.` in `o.tasks`, resolved to their table, and left out of the index expression.
        let mut qualifiers = Vec::new();
        let mut index_expr = String::new();
        let mut cursor = s.lexed[from].start;
        for j in from..=to {
            if s.toks[j].ident().is_some() && matches!(s.toks.get(j + 1), Some(Tok::Punct('.'))) && j + 2 <= to && s.toks[j + 2].ident().is_some() {
                qualifiers.push(s.toks[j].ident().unwrap_or_default().to_string());
                index_expr.extend(&s.chars[cursor..s.lexed[j].start]);
                cursor = s.lexed[j + 1].end;
            }
        }
        index_expr.extend(&s.chars[cursor..s.lexed[to].end]);
        let table = match qualifiers.first() {
            Some(q) => refs.iter().find(|r| r.answers_to(q)).filter(|r| qualifiers.iter().all(|x| r.answers_to(x))).cloned(),
            None if refs.len() == 1 => refs.first().cloned(),
            None => None,
        };
        out.push(Predicate { expr, index_expr, table, op: s.tok_text(op), slot, literal, json, function });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The statement from the report that started this: a count over three joins that can
    /// each match several rows, and an ILIKE on a JSON path.
    pub const REPORTED: &str = "SELECT COUNT(*) as count FROM orders o
 INNER JOIN stores s ON s.id = o.store_id
 LEFT JOIN addresses da ON da.order_id = o.id AND da.type = 'delivery'
 LEFT JOIN addresses pa ON pa.order_id = o.id AND pa.type = 'pickup'
 LEFT JOIN contacts c ON c.order_id = o.id
 WHERE ( o.last_updated_at > NOW() - INTERVAL '2 months') AND status >= $1 AND ((o.tasks->0->>'associatedName') ILIKE $2)";

    #[test]
    fn counts_over_joins_that_match_several_rows() {
        let f = inflation(REPORTED).expect("inflation");
        assert_eq!((f.aggregate.as_str(), f.function.as_str(), f.main.name.as_str()), ("COUNT(*)", "count", "orders"));
        let joins: Vec<_> = f.joins.iter().map(|j| (j.table.alias.as_deref().unwrap(), j.outer, j.to_many, j.used)).collect();
        assert_eq!(
            joins,
            [("s", false, Some(false), false), ("da", true, Some(true), false), ("pa", true, Some(true), false), ("c", true, Some(true), false)]
        );
        assert_eq!(f.joins[1].on, "da.order_id = o.id AND da.type = 'delivery'");
        // Unused outer joins dropped; none that match several rows left, so COUNT(*) stays.
        assert_eq!(
            f.rewrite.as_deref().unwrap(),
            "SELECT COUNT(*) as count FROM orders o
 INNER JOIN stores s ON s.id = o.store_id
 WHERE ( o.last_updated_at > NOW() - INTERVAL '2 months') AND status >= $1 AND ((o.tasks->0->>'associatedName') ILIKE $2)"
        );
    }

    #[test]
    fn a_used_join_counts_distinct_rows_instead() {
        let sql = r#"SELECT count("Order"."id") AS "count" FROM "orders" AS "Order" LEFT OUTER JOIN "order_items" AS "items" ON "Order"."id" = "items"."order_id" WHERE "items"."quantity" > ?"#;
        let f = inflation(sql).expect("inflation");
        assert!(f.joins[0].used && f.joins[0].outer);
        assert_eq!(
            f.rewrite.as_deref().unwrap(),
            r#"SELECT count(DISTINCT Order.id) AS "count" FROM "orders" AS "Order" LEFT OUTER JOIN "order_items" AS "items" ON "Order"."id" = "items"."order_id" WHERE "items"."quantity" > ?"#
        );
        // DISTINCT, GROUP BY, or joins on the joined table's id: nothing to say.
        assert!(inflation(&sql.replace("count(\"Order\"", "count(DISTINCT \"Order\"")).is_none());
        assert!(inflation("SELECT o.id, count(*) FROM orders o JOIN items i ON i.order_id = o.id GROUP BY o.id").is_none());
        assert!(inflation("SELECT count(*) FROM items i JOIN orders o ON o.id = i.order_id").is_none());
        assert!(inflation("SELECT * FROM orders o JOIN items i ON i.order_id = o.id").is_none());
    }

    #[test]
    fn conditions_with_their_expression_table_and_slot() {
        let p = predicates(REPORTED);
        assert_eq!(p.len(), 1, "{p:?}");
        let p = &p[0];
        assert_eq!(p.expr, "o.tasks->0->>'associatedName'");
        assert_eq!(p.index_expr, "tasks->0->>'associatedName'");
        assert_eq!(p.table.as_ref().map(|t| t.name.as_str()), Some("orders"));
        assert_eq!((p.op.as_str(), p.json, p.slot), ("ILIKE", true, Some(Slot { index: 1, param: 1 })));
        assert_eq!(p.hidden(true), Some(Hidden::LeadingWildcard));
        assert_eq!(p.hidden(false), Some(Hidden::CaseInsensitive));

        let mysql = "SELECT * FROM `users` WHERE LOWER(`email`) = ? AND `name` LIKE '%ada%' AND `id` = ?";
        let p = predicates(mysql);
        assert_eq!(p.len(), 2, "{p:?}");
        assert_eq!((p[0].expr.as_str(), p[0].function.as_deref(), p[0].slot), ("LOWER(`email`)", Some("lower"), Some(Slot { index: 0, param: 0 })));
        assert_eq!(p[0].hidden(false), Some(Hidden::Function));
        assert_eq!((p[1].expr.as_str(), p[1].literal.as_deref()), ("`name`", Some("'%ada%'")));
        assert_eq!(p[1].hidden(false), Some(Hidden::LeadingWildcard));

        // A plain column compared with a value is not this module's business; LIKE 'x%' is fine.
        assert!(predicates("select * from t where a = $1 and b like 'x%'")[0].hidden(false).is_none());
        // Built patterns: the literal that starts them.
        let built = predicates("select * from t where name ilike '%' || $1 || '%'");
        assert_eq!(built[0].hidden(false), Some(Hidden::LeadingWildcard));
    }
}
