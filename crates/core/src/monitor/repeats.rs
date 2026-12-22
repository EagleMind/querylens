//! Requests an SDK saw a problem in but didn't send → the issues they count towards. The SDK
//! names what it saw by shape (`loop`, `slow`…); an issue is keyed by finding id
//! (`n_plus_one:<fingerprint>`). Which loop it is depends on the values, which the counts
//! don't have, so a row can name several issues: the backend picks the one it knows for the
//! route. Pure.

use serde::Serialize;
use ts_rs::TS;

use super::envelope::Repeat;
use crate::capture::sql::{comments, shape};
use crate::fingerprint;
use crate::model::{FindingKind, StatementKind};

/// What to add to one issue.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepeatRow {
    pub transaction: String,
    /// Ids of the findings it can be, at most one of which these requests showed.
    pub keys: Vec<String>,
    pub requests: u32,
    pub occurrences: u32,
    pub impact_ms: f64,
    /// When the last of these requests ended, epoch milliseconds.
    pub last: f64,
}

pub fn rows(r: &Repeat) -> Vec<RepeatRow> {
    if r.requests == 0 {
        return Vec::new();
    }
    let transaction = r.name();
    let total_ms = r.total_ms.max(0.0);
    let has = |problem: &str| r.problems.iter().any(|p| p == problem);
    let row = |kinds: &[FindingKind], subject: &str, occurrences: u32, impact_ms: f64| RepeatRow {
        transaction: transaction.clone(),
        keys: kinds.iter().map(|k| format!("{}:{subject}", k.as_str())).collect(),
        requests: r.requests,
        occurrences,
        impact_ms,
        last: r.last,
    };
    let Some(sql) = &r.sql else {
        return if has("chatty") { vec![row(&[FindingKind::ChattyRequest], &transaction, r.calls, total_ms)] } else { Vec::new() };
    };
    let (sql, _) = comments::extract(sql);
    let fp = fingerprint::query_fp(&sql);
    let mut out = Vec::new();
    if has("loop") {
        let kinds: &[FindingKind] = match shape::kind(&sql) {
            StatementKind::Select => &[FindingKind::NPlusOne, FindingKind::DuplicateQuery],
            StatementKind::Other => &[FindingKind::DuplicateQuery],
            _ => &[FindingKind::LoopedWrites],
        };
        // Occurrences are loops: at least one per request.
        out.push(row(kinds, &fp, r.requests, total_ms));
    }
    if has("slow") {
        out.push(row(&[FindingKind::SlowQuery], &fp, r.calls, total_ms));
    }
    if has("large") {
        out.push(row(&[FindingKind::LargeResult], &fp, r.calls, total_ms));
    }
    if has("error") {
        out.push(row(&[FindingKind::QueryErrors], &fp, r.errors, 0.0));
    }
    if has("join") {
        out.push(row(&[FindingKind::RowInflation], &fp, r.calls, total_ms));
    }
    // Found from a wildcard, or from any other condition once the statement is slow.
    if has("pattern") || has("slow") {
        out.push(row(&[FindingKind::NonSargable], &fp, r.calls, total_ms));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::monitor::digest::{DigestRequest, digest};
    use crate::monitor::model::ProjectSettings;

    fn repeat(sql: Option<&str>, problems: &[&str]) -> Repeat {
        Repeat {
            name: Some("GET /orders".into()),
            sql: sql.map(String::from),
            problems: problems.iter().map(|p| p.to_string()).collect(),
            requests: 10,
            calls: 200,
            total_ms: 400.0,
            errors: 3,
            last: 5.0,
        }
    }

    /// The point of it all: the counts land on the key the request that was sent gave.
    #[test]
    fn keys_match_the_findings_of_the_request_sent() {
        let sql = r#"SELECT "id" FROM "items" WHERE "order_id" = ? AND "kind" IN (?, ?)"#;
        let queries: Vec<_> = (0..8).map(|i| serde_json::json!({ "at": i, "durationMs": 1, "sql": sql, "vh": format!("{i}"), "rows": 1 })).collect();
        let body = [
            serde_json::json!({ "type": "transaction", "name": "GET /orders", "start": 1, "queries": queries }),
            serde_json::json!({ "type": "repeats", "entries": [
                { "name": "GET /orders", "sql": sql.replace("(?, ?)", "(?)"), "problems": ["loop"], "requests": 99, "calls": 792, "totalMs": 800.0, "errors": 0, "last": 9 },
            ]}),
        ]
        .map(|v| v.to_string())
        .join("\n");
        let d = digest(&DigestRequest { body, orm: None, settings: ProjectSettings::default() });
        let found = &d.transactions[0].findings[0].finding;
        assert_eq!(found.kind, FindingKind::NPlusOne);
        assert_eq!(d.repeats.len(), 1);
        assert!(d.repeats[0].keys.contains(&found.id), "{:?}", d.repeats[0]);
        assert_eq!((d.repeats[0].requests, d.repeats[0].impact_ms, d.skipped), (99, 800.0, 0));
        assert_eq!(d.repeats[0].transaction, d.transactions[0].name);
    }

    #[test]
    fn each_issue_is_counted_once_per_request() {
        let ids = |r: &Repeat| rows(r).into_iter().map(|r| (r.keys[0].split(':').next().unwrap().to_string(), r.occurrences, r.impact_ms)).collect::<Vec<_>>();
        let of = |kind: &str, n: u32, ms: f64| (kind.to_string(), n, ms);
        assert_eq!(
            ids(&repeat(Some("SELECT * FROM t WHERE a LIKE ?"), &["slow", "pattern", "error"])),
            vec![of("slow_query", 200, 400.0), of("query_errors", 3, 0.0), of("non_sargable", 200, 400.0)]
        );
        assert_eq!(ids(&repeat(Some("INSERT INTO t (a) VALUES (?)"), &["loop"])), vec![of("looped_writes", 10, 400.0)]);
        let chatty = rows(&repeat(None, &["chatty"]));
        assert_eq!(chatty[0].keys, vec!["chatty_request:GET /orders".to_string()]);
        assert!(rows(&repeat(Some("SELECT 1"), &["something new"])).is_empty());
    }
}
