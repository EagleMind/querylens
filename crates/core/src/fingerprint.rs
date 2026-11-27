//! Stable fingerprints for "the same query".
//!
//! FNV-1a is used instead of `DefaultHasher` because the fingerprints are persisted and
//! must not change between Rust releases.

pub fn fnv1a(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// The last few characters of `s`: enough to see the operator or keyword before a literal.
fn tail(s: &str) -> &str {
    let start = s.char_indices().rev().nth(11).map_or(0, |(i, _)| i);
    &s[start..]
}

/// Right after a JSON operator (`->`, `->>`, `#>`, `#>>`): its operand is a key, an index
/// or a path, part of the statement's structure.
fn after_json_arrow(out: &str) -> bool {
    let t = tail(out).trim_end();
    t.ends_with("->") || t.ends_with("->>") || t.ends_with("#>") || t.ends_with("#>>")
}

/// `'2 months'` or (scrubbed by the SDK) `'? months'` after `interval`: its unit, the amount
/// being the value. `body` is the literal without its quotes, lowercased.
fn interval_unit(out: &str, body: &str) -> Option<String> {
    let t = tail(out).trim_end();
    let keyword = t.strip_suffix("interval").is_some_and(|before| !before.chars().next_back().is_some_and(|c| c.is_alphanumeric() || c == '_'));
    if !keyword {
        return None;
    }
    let (amount, unit) = body.trim().split_once(char::is_whitespace)?;
    let amount = amount.strip_prefix('-').unwrap_or(amount);
    let numeric = amount == "?" || (!amount.is_empty() && amount.chars().all(|c| c.is_ascii_digit() || c == '.'));
    let unit = unit.trim();
    (numeric && !unit.is_empty() && unit.chars().all(|c| c.is_ascii_alphabetic() || c == ' ')).then(|| unit.to_string())
}

/// Normalize SQL so that the same statement with different literals, parameters,
/// casing, whitespace, comments or IN-list lengths maps to one fingerprint. Parts of a
/// literal that are the statement's structure stay, as the SDK's scrubber keeps them: JSON
/// path operands (`->'key'`, `->>0`, `'$.a'`) and interval units (`interval '? months'`).
pub fn normalize_sql(sql: &str) -> String {
    let lower = sql.trim().trim_end_matches(';').to_lowercase();
    let chars: Vec<char> = lower.chars().collect();
    let is_ident = |c: char| c.is_alphanumeric() || c == '_';
    let mut out = String::with_capacity(lower.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let prev_ident = out.chars().next_back().is_some_and(is_ident);
        if c == '\'' {
            // String literal, with '' escapes.
            let start = i;
            i += 1;
            while i < chars.len() {
                if chars[i] == '\'' {
                    if chars.get(i + 1) == Some(&'\'') {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            i += 1;
            let literal: String = chars[start..i.min(chars.len())].iter().collect();
            let body = literal.get(1..literal.len().saturating_sub(1)).unwrap_or("");
            if after_json_arrow(&out) || body.starts_with("$.") || body.starts_with("$[") || body == "$" {
                out.push_str(&literal);
            } else if let Some(unit) = interval_unit(&out, body) {
                out.push_str(&format!("'? {unit}'"));
            } else {
                out.push('?');
            }
        } else if c == '"' || c == '`' {
            // Quoted identifier (PostgreSQL "…", MySQL `…`): copied as is (it may contain digits).
            let start = i;
            i += 1;
            while i < chars.len() && chars[i] != c {
                i += 1;
            }
            i += 1;
            out.extend(&chars[start..i.min(chars.len())]);
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i += 2;
        } else if c == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if (c == '$' || c == '?') && chars.get(i + 1).is_some_and(char::is_ascii_digit) {
            // Numbered placeholders: `$1` (PostgreSQL), `?1` (SQLite).
            i += 1;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            out.push('?');
        } else if c.is_ascii_digit() && !prev_ident {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                i += 1;
            }
            if after_json_arrow(&out) {
                // An array index (`tasks->0`): part of the path.
                out.extend(&chars[start..i]);
            } else {
                out.push('?');
            }
        } else if c.is_whitespace() {
            while i < chars.len() && chars[i].is_whitespace() {
                i += 1;
            }
            if !out.is_empty() {
                out.push(' ');
            }
        } else if is_ident(c) && !prev_ident {
            let start = i;
            while i < chars.len() && is_ident(chars[i]) {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            // ORMs inline booleans as literals, like numbers.
            out.push_str(if word == "true" || word == "false" { "?" } else { &word });
        } else {
            out.push(c);
            i += 1;
        }
    }
    // A trailing comment may have hidden the statement's own semicolon.
    collapse_lists(out.trim_end().trim_end_matches(';').trim_end())
}

/// `in (?, ?, ?)` → `in (?)` and `values (?, ?), (?, ?)` → `values (?)`: the number
/// of values doesn't make it a different statement.
fn collapse_lists(s: &str) -> String {
    let only_values = |body: &str| !body.is_empty() && body.split(',').all(|v| v.trim() == "?");
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(open) = rest.find('(') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let body = &after[..after.find(')').unwrap_or(0)];
        if !only_values(body) {
            out.push('(');
            rest = after;
            continue;
        }
        out.push_str("(?)");
        rest = &after[body.len() + 1..];
        // Further rows of a multi-row VALUES.
        while let Some(more) = rest.strip_prefix(", (").or_else(|| rest.strip_prefix(",(")) {
            let Some(end) = more.find(')').filter(|&e| only_values(&more[..e])) else { break };
            rest = &more[end + 1..];
        }
    }
    out.push_str(rest);
    out
}

pub fn query_fp(sql: &str) -> String {
    fnv1a(normalize_sql(sql).as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_params_and_whitespace_normalize_away() {
        let a = "SELECT * FROM orders WHERE user_id = 42 AND status = 'paid';";
        let b = "select *\n  from orders\n where user_id = 7 and status = 'it''s'";
        let c = "SELECT * FROM orders WHERE user_id = $1 AND status = $2";
        assert_eq!(normalize_sql(a), "select * from orders where user_id = ? and status = ?");
        assert_eq!(query_fp(a), query_fp(b));
        assert_eq!(query_fp(a), query_fp(c));
        // Digits inside identifiers are not literals.
        assert_eq!(normalize_sql("select t1.x from t1"), "select t1.x from t1");
        assert_ne!(query_fp(a), query_fp("SELECT * FROM users WHERE id = 1"));
    }

    #[test]
    fn mysql_backticks_and_placeholders() {
        assert_eq!(normalize_sql("SELECT * FROM `2fa_codes` WHERE `t1`.`id` IN (?, ?) LIMIT 1"), "select * from `2fa_codes` where `t1`.`id` in (?) limit ?");
        assert_eq!(query_fp("SELECT * FROM `users` WHERE `id` = 7"), query_fp("select * from `users` where `id` = ?"));
    }

    #[test]
    fn json_paths_and_interval_units_are_structure() {
        let a = "SELECT 1 FROM orders o WHERE o.tasks->0->>'associatedName' ILIKE $1 AND o.at > now() - INTERVAL '2 months'";
        assert_eq!(normalize_sql(a), "select ? from orders o where o.tasks->0->>'associatedname' ilike ? and o.at > now() - interval '? months'");
        // Another key, or another unit, is another statement; another amount is not.
        assert_ne!(query_fp(a), query_fp(&a.replace("associatedName", "assignee")));
        assert_ne!(query_fp(a), query_fp(&a.replace("months", "days")));
        assert_eq!(query_fp(a), query_fp(&a.replace("'2 months'", "'6 months'")));
        assert_eq!(normalize_sql("select json_extract(doc, '$.a[0]') from t where d = '$5'"), "select json_extract(doc, '$.a[0]') from t where d = ?");
    }

    #[test]
    fn comments_lists_and_booleans_normalize_away() {
        let tagged = r#"SELECT "id" FROM "Users" AS "User" WHERE "User"."id" IN (1, 2, 3) /*file='a.js%3A1'*/;"#;
        let plain = r#"SELECT "id" FROM "Users" AS "User" WHERE "User"."id" IN (7);"#;
        assert_eq!(normalize_sql(plain), r#"select "id" from "users" as "user" where "user"."id" in (?)"#);
        assert_eq!(query_fp(tagged), query_fp(plain));
        assert_eq!(query_fp("-- note\nselect 1 where a = true"), query_fp("select 1 where a = false"));
        assert_eq!(
            normalize_sql("INSERT INTO t (a, b) VALUES ($1, $2), ($3, $4) RETURNING id"),
            "insert into t (a, b) values (?) returning id"
        );
        // Function arguments and column lists are not value lists.
        assert_eq!(normalize_sql("select coalesce(a, b) from t"), "select coalesce(a, b) from t");
        assert_eq!(normalize_sql(r#"select "t1"."x2" from t1"#), r#"select "t1"."x2" from t1"#);
    }
}
