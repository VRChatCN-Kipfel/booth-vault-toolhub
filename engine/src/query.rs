use std::collections::{HashMap, HashSet};
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::norm::norm_query;

const MAX_NESTING_DEPTH: usize = 64;

pub trait QueryableItem {
    fn item_id(&self) -> &str;
    fn title(&self) -> &str;
    fn shop_name(&self) -> &str;
    fn category_dir(&self) -> &str;
    fn category_official(&self) -> Option<&str>;
    fn category_override(&self) -> Option<&str>;
    fn sub_category_official(&self) -> Option<&str>;
    fn sub_category_override(&self) -> Option<&str>;
    fn effective_tags(&self) -> Vec<String>;
    fn description_excerpt(&self) -> Option<&str>;
    fn effective_is_adult(&self) -> Option<bool>;
    fn archive_exts(&self) -> &[String];
    fn is_missing_three_piece(&self) -> bool;
    fn is_unindexed(&self) -> bool;
    fn is_outdated(&self) -> bool;
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct QueryError {
    pub message: String,
    pub offset: usize,
    pub expected: String,
}

impl fmt::Display for QueryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} (offset {}, expected {})",
            self.message, self.offset, self.expected
        )
    }
}

impl std::error::Error for QueryError {}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum AgeFilter {
    All,
    Adult,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum StatusFilter {
    Ok,
    Missing,
    Unindexed,
    Outdated,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum FieldQuery {
    Name(String),
    Shop(String),
    Category(String),
    SubCategory(String),
    Tag(String),
    Description(String),
    Age(AgeFilter),
    Id(String),
    Ext(String),
    Status(StatusFilter),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum QueryExpr {
    MatchAll,
    Bare(String),
    Field(FieldQuery),
    Not(Box<QueryExpr>),
    And(Vec<QueryExpr>),
    Or(Vec<QueryExpr>),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompletionItem {
    pub kind: String,
    pub value: String,
    pub label: String,
    pub count: usize,
    pub insert_text: String,
}

pub fn parse_query(input: &str) -> Result<QueryExpr, QueryError> {
    let tokens = tokenize(input)?;
    if tokens.is_empty() {
        return Ok(QueryExpr::MatchAll);
    }
    let mut parser = Parser {
        tokens: &tokens,
        pos: 0,
        input_len: input.len(),
        depth: 0,
    };
    let expr = parser.parse_or()?;
    if let Some(tok) = parser.peek() {
        return Err(QueryError {
            message: format!(
                "{} {}",
                crate::i18n::pick("意外的标记", "予期しないトークン", "Unexpected token"),
                describe_token(&tok.kind)
            ),
            offset: tok.offset,
            expected: "end of query".to_string(),
        });
    }
    Ok(expr)
}

impl QueryExpr {
    pub fn parse(input: &str) -> Result<Self, QueryError> {
        parse_query(input)
    }

    pub fn matches<T: QueryableItem>(&self, item: &T) -> bool {
        match self {
            QueryExpr::MatchAll => true,
            QueryExpr::Bare(needle) => matches_bare(item, needle),
            QueryExpr::Field(field) => matches_field(item, field),
            QueryExpr::Not(inner) => !inner.matches(item),
            QueryExpr::And(children) => children.iter().all(|c| c.matches(item)),
            QueryExpr::Or(children) => children.iter().any(|c| c.matches(item)),
        }
    }

    pub fn filter<'a, T: QueryableItem>(&self, items: &'a [T]) -> Vec<&'a T> {
        items.iter().filter(|item| self.matches(*item)).collect()
    }
}

pub fn evaluate<T: QueryableItem>(expr: &QueryExpr, item: &T) -> bool {
    expr.matches(item)
}

/// 行为契约：归一后为空的查询词绝不匹配任何记录（空不匹配），防止符号串退化成全量命中。
fn norm_contains(haystack: &str, needle_norm: &str) -> bool {
    if needle_norm.is_empty() {
        return false;
    }
    norm_query(haystack).contains(needle_norm)
}

fn matches_bare<T: QueryableItem>(item: &T, needle_norm: &str) -> bool {
    if needle_norm.is_empty() {
        return false;
    }
    norm_contains(item.title(), needle_norm)
        || norm_contains(item.shop_name(), needle_norm)
        || norm_contains(item.item_id(), needle_norm)
        || item
            .effective_tags()
            .iter()
            .any(|t| norm_contains(t, needle_norm))
        || norm_contains(item.category_dir(), needle_norm)
        || item
            .category_official()
            .is_some_and(|v| norm_contains(v, needle_norm))
        || item
            .category_override()
            .is_some_and(|v| norm_contains(v, needle_norm))
        || item
            .sub_category_official()
            .is_some_and(|v| norm_contains(v, needle_norm))
        || item
            .sub_category_override()
            .is_some_and(|v| norm_contains(v, needle_norm))
        || item
            .description_excerpt()
            .is_some_and(|v| norm_contains(v, needle_norm))
}

fn matches_field<T: QueryableItem>(item: &T, field: &FieldQuery) -> bool {
    match field {
        FieldQuery::Name(needle) => norm_contains(item.title(), needle),
        FieldQuery::Shop(needle) => norm_contains(item.shop_name(), needle),
        FieldQuery::Category(needle) => {
            norm_contains(item.category_dir(), needle)
                || item
                    .category_official()
                    .is_some_and(|v| norm_contains(v, needle))
                || item
                    .category_override()
                    .is_some_and(|v| norm_contains(v, needle))
        }
        FieldQuery::SubCategory(needle) => {
            item.sub_category_override()
                .is_some_and(|v| norm_contains(v, needle))
                || item
                    .sub_category_official()
                    .is_some_and(|v| norm_contains(v, needle))
        }
        FieldQuery::Tag(needle) => item
            .effective_tags()
            .iter()
            .any(|t| norm_contains(t, needle)),
        FieldQuery::Description(needle) => item
            .description_excerpt()
            .is_some_and(|v| norm_contains(v, needle)),
        FieldQuery::Age(age) => match age {
            AgeFilter::All => item.effective_is_adult() == Some(false),
            AgeFilter::Adult => item.effective_is_adult() == Some(true),
            AgeFilter::Unknown => item.effective_is_adult().is_none(),
        },
        FieldQuery::Id(needle) => !needle.is_empty() && item.item_id() == needle,
        FieldQuery::Ext(needle) => {
            !needle.is_empty()
                && item
                    .archive_exts()
                    .iter()
                    .any(|ext| ext.trim_start_matches('.').eq_ignore_ascii_case(needle))
        }
        FieldQuery::Status(status) => match status {
            StatusFilter::Ok => !item.is_missing_three_piece() && !item.is_unindexed(),
            StatusFilter::Missing => item.is_missing_three_piece(),
            StatusFilter::Unindexed => item.is_unindexed(),
            StatusFilter::Outdated => item.is_outdated(),
        },
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokenKind {
    LParen,
    RParen,
    Minus,
    Or,
    Word(String),
    Phrase(String),
    Field {
        name: String,
        value: String,
        value_offset: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Token {
    kind: TokenKind,
    offset: usize,
}

fn describe_token(kind: &TokenKind) -> String {
    match kind {
        TokenKind::LParen => "`(`".to_string(),
        TokenKind::RParen => "`)`".to_string(),
        TokenKind::Minus => "`-`".to_string(),
        TokenKind::Or => "`OR`".to_string(),
        TokenKind::Word(w) => format!("`{w}`"),
        TokenKind::Phrase(p) => format!("`\"{p}\"`"),
        TokenKind::Field { name, value, .. } => format!("`{name}:{value}`"),
    }
}

fn is_ident(s: &str) -> bool {
    let mut bytes = s.bytes();
    match bytes.next() {
        Some(b) if b.is_ascii_alphabetic() || b == b'_' => {
            bytes.all(|c| c.is_ascii_alphanumeric() || c == b'_')
        }
        _ => false,
    }
}

fn lex_quoted(input: &str, open_offset: usize) -> Result<(String, usize), QueryError> {
    let mut out = String::new();
    let mut chars = input[open_offset + 1..].char_indices();
    while let Some((rel, ch)) = chars.next() {
        if ch == '\\' {
            match chars.next() {
                Some((_, '"')) => out.push('"'),
                Some((_, '\\')) => out.push('\\'),
                Some((_, other)) => {
                    out.push('\\');
                    out.push(other);
                }
                None => {
                    return Err(QueryError {
                        message: crate::i18n::pick(
                            "引号未闭合",
                            "引用符が閉じられていません",
                            "Unclosed quote",
                        )
                        .to_string(),
                        offset: open_offset,
                        expected: "closing '\"'".to_string(),
                    });
                }
            }
        } else if ch == '"' {
            return Ok((out, open_offset + 1 + rel + 1));
        } else {
            out.push(ch);
        }
    }
    Err(QueryError {
        message: crate::i18n::pick("引号未闭合", "引用符が閉じられていません", "Unclosed quote")
            .to_string(),
        offset: open_offset,
        expected: "closing '\"'".to_string(),
    })
}

fn tokenize(input: &str) -> Result<Vec<Token>, QueryError> {
    let mut tokens = Vec::new();
    let mut pos = 0;

    while pos < input.len() {
        let ch = match input[pos..].chars().next() {
            Some(c) => c,
            None => break,
        };
        if ch.is_whitespace() {
            pos += ch.len_utf8();
            continue;
        }

        let start = pos;
        match ch {
            '(' => {
                tokens.push(Token {
                    kind: TokenKind::LParen,
                    offset: start,
                });
                pos += 1;
            }
            ')' => {
                tokens.push(Token {
                    kind: TokenKind::RParen,
                    offset: start,
                });
                pos += 1;
            }
            '-' => {
                let next = input[pos + 1..].chars().next();
                if next.is_none() || next.is_some_and(|c| c.is_whitespace() || c == ')') {
                    return Err(QueryError {
                        message: crate::i18n::pick(
                            "排除符 `-` 后缺少表达式",
                            "除外演算子 `-` の後に式がありません",
                            "Missing expression after `-`",
                        )
                        .to_string(),
                        offset: start,
                        expected: "term, '(' or '\"' after '-'".to_string(),
                    });
                }
                tokens.push(Token {
                    kind: TokenKind::Minus,
                    offset: start,
                });
                pos += 1;
            }
            '"' => {
                let (val, next_pos) = lex_quoted(input, start)?;
                tokens.push(Token {
                    kind: TokenKind::Phrase(val),
                    offset: start,
                });
                pos = next_pos;
            }
            ':' => {
                return Err(QueryError {
                    message: crate::i18n::pick(
                        "冒号 `:` 前缺少字段名",
                        "コロン `:` の前にフィールド名がありません",
                        "Missing field name before `:`",
                    )
                    .to_string(),
                    offset: start,
                    expected: "field name before ':'".to_string(),
                });
            }
            _ => {
                let mut end = start;
                let mut first_colon: Option<usize> = None;
                for (rel, c) in input[start..].char_indices() {
                    if c.is_whitespace() || matches!(c, '(' | ')' | '"') {
                        break;
                    }
                    if c == ':' && first_colon.is_none() {
                        first_colon = Some(start + rel);
                    }
                    end = start + rel + c.len_utf8();
                }

                if let Some(colon_pos) = first_colon {
                    let lhs = &input[start..colon_pos];
                    if is_ident(lhs) {
                        let val_start = colon_pos + 1;
                        match input[val_start..].chars().next() {
                            Some('"') => {
                                let (val, next_pos) = lex_quoted(input, val_start)?;
                                tokens.push(Token {
                                    kind: TokenKind::Field {
                                        name: lhs.to_string(),
                                        value: val,
                                        value_offset: val_start,
                                    },
                                    offset: start,
                                });
                                pos = next_pos;
                            }
                            None => {
                                return Err(QueryError {
                                    message: match crate::i18n::current_locale() {
                                        crate::i18n::Locale::ZhCn => {
                                            format!("字段 `{lhs}:` 缺少查询值")
                                        }
                                        crate::i18n::Locale::Ja => {
                                            format!("フィールド `{lhs}:` に値がありません")
                                        }
                                        crate::i18n::Locale::En => {
                                            format!("Missing value for field `{lhs}:`")
                                        }
                                    },
                                    offset: val_start,
                                    expected: "field value".to_string(),
                                });
                            }
                            Some(c) if c.is_whitespace() || matches!(c, '(' | ')') => {
                                return Err(QueryError {
                                    message: match crate::i18n::current_locale() {
                                        crate::i18n::Locale::ZhCn => {
                                            format!("字段 `{lhs}:` 缺少查询值")
                                        }
                                        crate::i18n::Locale::Ja => {
                                            format!("フィールド `{lhs}:` に値がありません")
                                        }
                                        crate::i18n::Locale::En => {
                                            format!("Missing value for field `{lhs}:`")
                                        }
                                    },
                                    offset: val_start,
                                    expected: "field value".to_string(),
                                });
                            }
                            Some(_) => {
                                let val = &input[val_start..end];
                                tokens.push(Token {
                                    kind: TokenKind::Field {
                                        name: lhs.to_string(),
                                        value: val.to_string(),
                                        value_offset: val_start,
                                    },
                                    offset: start,
                                });
                                pos = end;
                            }
                        }
                        continue;
                    }
                }

                let word = &input[start..end];
                if word == "OR" {
                    tokens.push(Token {
                        kind: TokenKind::Or,
                        offset: start,
                    });
                } else {
                    tokens.push(Token {
                        kind: TokenKind::Word(word.to_string()),
                        offset: start,
                    });
                }
                pos = end;
            }
        }
    }

    Ok(tokens)
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    input_len: usize,
    depth: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a Token> {
        self.tokens.get(self.pos)
    }

    fn advance(&mut self) -> Option<&'a Token> {
        let tok = self.tokens.get(self.pos)?;
        self.pos += 1;
        Some(tok)
    }

    fn parse_or(&mut self) -> Result<QueryExpr, QueryError> {
        let first = self.parse_and()?;
        let mut branches = vec![first];
        while matches!(self.peek().map(|t| &t.kind), Some(TokenKind::Or)) {
            self.advance();
            if self.peek().is_none()
                || matches!(
                    self.peek().map(|t| &t.kind),
                    Some(TokenKind::RParen | TokenKind::Or)
                )
            {
                let err_offset = self.peek().map_or(self.input_len, |t| t.offset);
                return Err(QueryError {
                    message: crate::i18n::pick(
                        "`OR` 右侧缺少表达式",
                        "`OR` の右側に式がありません",
                        "Missing expression after `OR`",
                    )
                    .to_string(),
                    offset: err_offset,
                    expected: "expression after 'OR'".to_string(),
                });
            }
            branches.push(self.parse_and()?);
        }
        if branches.len() == 1 {
            Ok(branches.pop().unwrap())
        } else {
            Ok(QueryExpr::Or(branches))
        }
    }

    fn parse_and(&mut self) -> Result<QueryExpr, QueryError> {
        let first = self.parse_unary()?;
        let mut terms = vec![first];
        while let Some(tok) = self.peek() {
            if matches!(tok.kind, TokenKind::Or | TokenKind::RParen) {
                break;
            }
            terms.push(self.parse_unary()?);
        }
        if terms.len() == 1 {
            Ok(terms.pop().unwrap())
        } else {
            Ok(QueryExpr::And(terms))
        }
    }

    fn parse_unary(&mut self) -> Result<QueryExpr, QueryError> {
        let Some(tok) = self.peek() else {
            return Err(QueryError {
                message: crate::i18n::pick(
                    "查询意外结束",
                    "クエリが途中で終了しました",
                    "Unexpected end of query",
                )
                .to_string(),
                offset: self.input_len,
                expected: "term, '-', or '('".to_string(),
            });
        };

        if self.depth >= MAX_NESTING_DEPTH {
            return Err(QueryError {
                message: crate::i18n::pick(
                    "表达式嵌套层级过深",
                    "式のネストが深すぎます",
                    "Expression nesting is too deep",
                )
                .to_string(),
                offset: tok.offset,
                expected: "shallower expression".to_string(),
            });
        }

        match &tok.kind {
            TokenKind::Minus => {
                self.advance();
                self.depth += 1;
                let inner = self.parse_unary();
                self.depth -= 1;
                Ok(QueryExpr::Not(Box::new(inner?)))
            }
            TokenKind::LParen => {
                let open_offset = tok.offset;
                self.advance();
                if let Some(next) = self.peek()
                    && matches!(next.kind, TokenKind::RParen)
                {
                    return Err(QueryError {
                        message: crate::i18n::pick(
                            "空括号 `()` 无效",
                            "空の括弧 `()` は無効です",
                            "Empty parentheses `()` are invalid",
                        )
                        .to_string(),
                        offset: next.offset,
                        expected: "expression inside '()'".to_string(),
                    });
                }
                self.depth += 1;
                let inner = self.parse_or();
                self.depth -= 1;
                let inner = inner?;
                match self.peek() {
                    Some(t) if matches!(t.kind, TokenKind::RParen) => {
                        self.advance();
                        Ok(inner)
                    }
                    Some(t) => Err(QueryError {
                        message: match crate::i18n::current_locale() {
                            crate::i18n::Locale::ZhCn => {
                                format!("括号未闭合（起始于偏移 {open_offset}）")
                            }
                            crate::i18n::Locale::Ja => {
                                format!("括弧が閉じられていません（開始位置 {open_offset}）")
                            }
                            crate::i18n::Locale::En => {
                                format!("Unclosed parenthesis (started at offset {open_offset})")
                            }
                        },
                        offset: t.offset,
                        expected: "')'".to_string(),
                    }),
                    None => Err(QueryError {
                        message: match crate::i18n::current_locale() {
                            crate::i18n::Locale::ZhCn => {
                                format!("括号未闭合（起始于偏移 {open_offset}）")
                            }
                            crate::i18n::Locale::Ja => {
                                format!("括弧が閉じられていません（開始位置 {open_offset}）")
                            }
                            crate::i18n::Locale::En => {
                                format!("Unclosed parenthesis (started at offset {open_offset})")
                            }
                        },
                        offset: self.input_len,
                        expected: "')'".to_string(),
                    }),
                }
            }
            TokenKind::RParen => Err(QueryError {
                message: crate::i18n::pick(
                    "多余的右括号 `)`",
                    "余分な閉じ括弧 `)` があります",
                    "Unexpected closing parenthesis `)`",
                )
                .to_string(),
                offset: tok.offset,
                expected: "term, '-', or '('".to_string(),
            }),
            TokenKind::Or => Err(QueryError {
                message: crate::i18n::pick(
                    "`OR` 左侧缺少表达式",
                    "`OR` の左側に式がありません",
                    "Missing expression before `OR`",
                )
                .to_string(),
                offset: tok.offset,
                expected: "term, '-', or '('".to_string(),
            }),
            TokenKind::Word(w) | TokenKind::Phrase(w) => {
                let normalized = norm_query(w);
                self.advance();
                Ok(QueryExpr::Bare(normalized))
            }
            TokenKind::Field {
                name,
                value,
                value_offset,
            } => {
                let field_offset = tok.offset;
                let fq = parse_field(name, field_offset, value, *value_offset)?;
                self.advance();
                Ok(QueryExpr::Field(fq))
            }
        }
    }
}

fn parse_field(
    name: &str,
    field_offset: usize,
    value: &str,
    value_offset: usize,
) -> Result<FieldQuery, QueryError> {
    match name.to_ascii_lowercase().as_str() {
        "name" => Ok(FieldQuery::Name(norm_query(value))),
        "shop" => Ok(FieldQuery::Shop(norm_query(value))),
        "category" | "cat" => Ok(FieldQuery::Category(norm_query(value))),
        "subcategory" | "sub" => Ok(FieldQuery::SubCategory(norm_query(value))),
        "tag" => Ok(FieldQuery::Tag(norm_query(value))),
        "description" | "desc" => Ok(FieldQuery::Description(norm_query(value))),
        "age" => match value.to_ascii_lowercase().as_str() {
            "all" => Ok(FieldQuery::Age(AgeFilter::All)),
            "adult" => Ok(FieldQuery::Age(AgeFilter::Adult)),
            "unknown" => Ok(FieldQuery::Age(AgeFilter::Unknown)),
            _ => Err(QueryError {
                message: match crate::i18n::current_locale() {
                    crate::i18n::Locale::ZhCn => format!("无效的 age 值 `{value}`"),
                    crate::i18n::Locale::Ja => format!("無効な age 値 `{value}`"),
                    crate::i18n::Locale::En => format!("Invalid age value `{value}`"),
                },
                offset: value_offset,
                expected: "all, adult, or unknown".to_string(),
            }),
        },
        "id" => Ok(FieldQuery::Id(value.to_string())),
        "ext" => Ok(FieldQuery::Ext(
            value.trim_start_matches('.').to_ascii_lowercase(),
        )),
        "status" => match value.to_ascii_lowercase().as_str() {
            "ok" => Ok(FieldQuery::Status(StatusFilter::Ok)),
            "missing" => Ok(FieldQuery::Status(StatusFilter::Missing)),
            "unindexed" => Ok(FieldQuery::Status(StatusFilter::Unindexed)),
            "outdated" => Ok(FieldQuery::Status(StatusFilter::Outdated)),
            _ => Err(QueryError {
                message: match crate::i18n::current_locale() {
                    crate::i18n::Locale::ZhCn => format!("无效的 status 值 `{value}`"),
                    crate::i18n::Locale::Ja => format!("無効な status 値 `{value}`"),
                    crate::i18n::Locale::En => format!("Invalid status value `{value}`"),
                },
                offset: value_offset,
                expected: "ok, missing, unindexed, or outdated".to_string(),
            }),
        },
        _ => Err(QueryError {
            message: match crate::i18n::current_locale() {
                crate::i18n::Locale::ZhCn => format!("未知查询字段 `{name}`"),
                crate::i18n::Locale::Ja => format!("不明なクエリフィールド `{name}`"),
                crate::i18n::Locale::En => format!("Unknown query field `{name}`"),
            },
            offset: field_offset,
            expected:
                "name, shop, category/cat, subCategory/sub, tag, description/desc, age, id, ext, or status"
                    .to_string(),
        }),
    }
}

fn floor_char_boundary(s: &str, mut index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn format_field_insert(neg_prefix: &str, field_raw: &str, value: &str) -> String {
    let needs_quote = value.is_empty()
        || value
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '(' | ')' | '"'));
    if needs_quote {
        let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
        format!("{neg_prefix}{field_raw}:\"{escaped}\"")
    } else {
        format!("{neg_prefix}{field_raw}:{value}")
    }
}

fn active_token_at_cursor(prefix: &str) -> (&str, bool) {
    let mut in_quote = false;
    let mut escape = false;
    let mut token_start = 0;

    for (idx, ch) in prefix.char_indices() {
        if in_quote {
            if escape {
                escape = false;
            } else if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_quote = false;
            }
        } else if ch.is_whitespace() || matches!(ch, '(' | ')') {
            token_start = idx + ch.len_utf8();
        } else if ch == '"' {
            in_quote = true;
        }
    }

    (&prefix[token_start..], in_quote)
}

fn value_matches_filter(candidate: &str, raw_filter: &str, norm_filter: &str) -> bool {
    if raw_filter.is_empty() {
        return true;
    }
    norm_contains(candidate, norm_filter)
}

fn sort_and_truncate(items: &mut Vec<CompletionItem>, limit: usize) {
    items.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.value.cmp(&b.value)));
    items.truncate(limit);
}

fn collect_counts<T: QueryableItem>(
    items: &[T],
    mut extract: impl FnMut(&T, &mut HashSet<String>),
) -> HashMap<String, usize> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in items {
        seen.clear();
        extract(item, &mut seen);
        for key in &seen {
            if !key.is_empty() {
                *counts.entry(key.clone()).or_insert(0) += 1;
            }
        }
    }
    counts
}

fn suggest_field_values<T: QueryableItem>(
    items: &[T],
    neg_prefix: &str,
    field_raw: &str,
    val_raw: &str,
    limit: usize,
) -> Vec<CompletionItem> {
    let val_filter = val_raw
        .strip_prefix('"')
        .map(|s| s.strip_suffix('"').unwrap_or(s))
        .unwrap_or(val_raw);
    let val_norm = norm_query(val_filter);

    let mut out = Vec::new();
    match field_raw.to_ascii_lowercase().as_str() {
        "tag" => {
            let counts = collect_counts(items, |item, seen| {
                for t in item.effective_tags() {
                    seen.insert(t);
                }
            });
            for (val, count) in counts {
                if value_matches_filter(&val, val_filter, &val_norm) {
                    out.push(CompletionItem {
                        kind: "tag".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, &val),
                        label: val.clone(),
                        value: val,
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        "shop" => {
            let counts = collect_counts(items, |item, seen| {
                seen.insert(item.shop_name().to_string());
            });
            for (val, count) in counts {
                if value_matches_filter(&val, val_filter, &val_norm) {
                    out.push(CompletionItem {
                        kind: "shop".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, &val),
                        label: val.clone(),
                        value: val,
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        "category" | "cat" => {
            let counts = collect_counts(items, |item, seen| {
                seen.insert(item.category_dir().to_string());
                if let Some(v) = item.category_official() {
                    seen.insert(v.to_string());
                }
                if let Some(v) = item.category_override() {
                    seen.insert(v.to_string());
                }
            });
            for (val, count) in counts {
                if value_matches_filter(&val, val_filter, &val_norm) {
                    out.push(CompletionItem {
                        kind: "category".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, &val),
                        label: val.clone(),
                        value: val,
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        "subcategory" | "sub" => {
            let counts = collect_counts(items, |item, seen| {
                if let Some(v) = item.sub_category_override() {
                    seen.insert(v.to_string());
                }
                if let Some(v) = item.sub_category_official() {
                    seen.insert(v.to_string());
                }
            });
            for (val, count) in counts {
                if value_matches_filter(&val, val_filter, &val_norm) {
                    out.push(CompletionItem {
                        kind: "subCategory".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, &val),
                        label: val.clone(),
                        value: val,
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        "ext" => {
            let ext_filter = val_filter.trim_start_matches('.').to_ascii_lowercase();
            let counts = collect_counts(items, |item, seen| {
                for ext in item.archive_exts() {
                    let clean = ext.trim_start_matches('.').to_ascii_lowercase();
                    if !clean.is_empty() {
                        seen.insert(clean);
                    }
                }
            });
            for (val, count) in counts {
                if ext_filter.is_empty() || val.contains(&ext_filter) {
                    out.push(CompletionItem {
                        kind: "ext".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, &val),
                        label: val.clone(),
                        value: val,
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        "age" => {
            let mut all_cnt = 0usize;
            let mut adult_cnt = 0usize;
            let mut unknown_cnt = 0usize;
            for item in items {
                match item.effective_is_adult() {
                    Some(false) => all_cnt += 1,
                    Some(true) => adult_cnt += 1,
                    None => unknown_cnt += 1,
                }
            }
            let needle = val_filter.to_ascii_lowercase();
            for (val, label, count) in [
                ("all", "全年龄", all_cnt),
                ("adult", "成人向", adult_cnt),
                ("unknown", "未知分级", unknown_cnt),
            ] {
                if needle.is_empty()
                    || val.contains(&needle)
                    || (!val_norm.is_empty() && norm_contains(label, &val_norm))
                {
                    out.push(CompletionItem {
                        kind: "age".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, val),
                        label: format!("{val} · {label}"),
                        value: val.to_string(),
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        "status" => {
            let mut ok_cnt = 0usize;
            let mut missing_cnt = 0usize;
            let mut unindexed_cnt = 0usize;
            let mut outdated_cnt = 0usize;
            for item in items {
                if !item.is_missing_three_piece() && !item.is_unindexed() {
                    ok_cnt += 1;
                }
                if item.is_missing_three_piece() {
                    missing_cnt += 1;
                }
                if item.is_unindexed() {
                    unindexed_cnt += 1;
                }
                if item.is_outdated() {
                    outdated_cnt += 1;
                }
            }
            let needle = val_filter.to_ascii_lowercase();
            for (val, label, count) in [
                ("ok", "正常", ok_cnt),
                ("missing", "缺三件套", missing_cnt),
                ("unindexed", "未补齐", unindexed_cnt),
                ("outdated", "有更新", outdated_cnt),
            ] {
                if needle.is_empty()
                    || val.contains(&needle)
                    || (!val_norm.is_empty() && norm_contains(label, &val_norm))
                {
                    out.push(CompletionItem {
                        kind: "status".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, val),
                        label: format!("{val} · {label}"),
                        value: val.to_string(),
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        "id" => {
            let mut counts: HashMap<String, (usize, String)> = HashMap::new();
            for item in items {
                let id = item.item_id();
                if id.is_empty() {
                    continue;
                }
                if val_filter.is_empty() || id.contains(val_filter) {
                    let entry = counts
                        .entry(id.to_string())
                        .or_insert_with(|| (0, item.title().to_string()));
                    entry.0 += 1;
                }
            }
            for (val, (count, title)) in counts {
                let label = if title.is_empty() {
                    val.clone()
                } else {
                    format!("{val} · {title}")
                };
                out.push(CompletionItem {
                    kind: "id".to_string(),
                    insert_text: format_field_insert(neg_prefix, field_raw, &val),
                    label,
                    value: val,
                    count,
                });
            }
            sort_and_truncate(&mut out, limit);
        }
        "name" => {
            let counts = collect_counts(items, |item, seen| {
                seen.insert(item.title().to_string());
            });
            for (val, count) in counts {
                if value_matches_filter(&val, val_filter, &val_norm) {
                    out.push(CompletionItem {
                        kind: "name".to_string(),
                        insert_text: format_field_insert(neg_prefix, field_raw, &val),
                        label: val.clone(),
                        value: val,
                        count,
                    });
                }
            }
            sort_and_truncate(&mut out, limit);
        }
        _ => {}
    }

    out
}

pub fn suggest_completions<T: QueryableItem>(
    items: &[T],
    input: &str,
    cursor_byte: usize,
    limit: usize,
) -> Vec<CompletionItem> {
    if limit == 0 {
        return Vec::new();
    }

    let cursor = floor_char_boundary(input, cursor_byte);
    let prefix = &input[..cursor];
    let (active, in_quote) = active_token_at_cursor(prefix);
    let (neg_prefix, body) = match active.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", active),
    };

    if let Some((field_raw, val_raw)) = body.split_once(':') {
        if is_ident(field_raw) {
            return suggest_field_values(items, neg_prefix, field_raw, val_raw, limit);
        }
        return Vec::new();
    }

    if in_quote {
        return Vec::new();
    }

    let body_lower = body.to_ascii_lowercase();
    let field_specs: [(&str, &[&str], &str, usize); 10] = [
        (
            "tag",
            &["tag"],
            "标签",
            items
                .iter()
                .filter(|i| !i.effective_tags().is_empty())
                .count(),
        ),
        (
            "shop",
            &["shop"],
            "店铺",
            items.iter().filter(|i| !i.shop_name().is_empty()).count(),
        ),
        (
            "cat",
            &["cat", "category"],
            "分类",
            items
                .iter()
                .filter(|i| {
                    !i.category_dir().is_empty()
                        || i.category_official().is_some_and(|v| !v.is_empty())
                        || i.category_override().is_some_and(|v| !v.is_empty())
                })
                .count(),
        ),
        (
            "sub",
            &["sub", "subcategory"],
            "子分类",
            items
                .iter()
                .filter(|i| {
                    i.sub_category_official().is_some_and(|v| !v.is_empty())
                        || i.sub_category_override().is_some_and(|v| !v.is_empty())
                })
                .count(),
        ),
        ("status", &["status"], "状态", items.len()),
        ("age", &["age"], "分级", items.len()),
        (
            "ext",
            &["ext"],
            "文件后缀",
            items
                .iter()
                .filter(|i| !i.archive_exts().is_empty())
                .count(),
        ),
        (
            "name",
            &["name"],
            "标题",
            items.iter().filter(|i| !i.title().is_empty()).count(),
        ),
        (
            "desc",
            &["desc", "description"],
            "简介",
            items
                .iter()
                .filter(|i| i.description_excerpt().is_some_and(|v| !v.is_empty()))
                .count(),
        ),
        (
            "id",
            &["id"],
            "商品 ID",
            items.iter().filter(|i| !i.item_id().is_empty()).count(),
        ),
    ];

    let mut out = Vec::new();
    for (primary, aliases, desc, count) in field_specs {
        if body_lower.is_empty() || aliases.iter().any(|a| a.starts_with(&body_lower)) {
            out.push(CompletionItem {
                kind: "field".to_string(),
                value: format!("{primary}:"),
                label: format!("{primary}: {desc}"),
                count,
                insert_text: format!("{neg_prefix}{primary}:"),
            });
        }
    }

    if !body.is_empty() && out.len() < limit {
        let mut extra = Vec::new();
        extra.extend(suggest_field_values(items, neg_prefix, "tag", body, limit));
        extra.extend(suggest_field_values(items, neg_prefix, "shop", body, limit));
        extra.extend(suggest_field_values(items, neg_prefix, "cat", body, limit));
        extra.extend(suggest_field_values(items, neg_prefix, "sub", body, limit));
        sort_and_truncate(&mut extra, limit.saturating_sub(out.len()));
        out.extend(extra);
    }

    out.truncate(limit);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Default)]
    struct MockItem {
        id: String,
        title: String,
        shop: String,
        cat_dir: String,
        cat_official: Option<String>,
        cat_override: Option<String>,
        sub_official: Option<String>,
        sub_override: Option<String>,
        tags: Vec<String>,
        desc: Option<String>,
        is_adult: Option<bool>,
        exts: Vec<String>,
        missing: bool,
        unindexed: bool,
        outdated: bool,
    }

    impl QueryableItem for MockItem {
        fn item_id(&self) -> &str {
            &self.id
        }
        fn title(&self) -> &str {
            &self.title
        }
        fn shop_name(&self) -> &str {
            &self.shop
        }
        fn category_dir(&self) -> &str {
            &self.cat_dir
        }
        fn category_official(&self) -> Option<&str> {
            self.cat_official.as_deref()
        }
        fn category_override(&self) -> Option<&str> {
            self.cat_override.as_deref()
        }
        fn sub_category_official(&self) -> Option<&str> {
            self.sub_official.as_deref()
        }
        fn sub_category_override(&self) -> Option<&str> {
            self.sub_override.as_deref()
        }
        fn effective_tags(&self) -> Vec<String> {
            self.tags.clone()
        }
        fn description_excerpt(&self) -> Option<&str> {
            self.desc.as_deref()
        }
        fn effective_is_adult(&self) -> Option<bool> {
            self.is_adult
        }
        fn archive_exts(&self) -> &[String] {
            &self.exts
        }
        fn is_missing_three_piece(&self) -> bool {
            self.missing
        }
        fn is_unindexed(&self) -> bool {
            self.unindexed
        }
        fn is_outdated(&self) -> bool {
            self.outdated
        }
    }

    fn sample_items() -> Vec<MockItem> {
        vec![
            MockItem {
                id: "9502788".into(),
                title: "【キプフェル対応】White Make Set".into(),
                shop: "pomumu".into(),
                cat_dir: "3D服装".into(),
                cat_official: Some("3Dモデル".into()),
                cat_override: Some("常用服装".into()),
                sub_official: Some("3D衣装".into()),
                sub_override: Some("连衣裙".into()),
                tags: vec!["キプフェル".into(), "VRChat".into(), "lilToon".into()],
                desc: Some("lilToon 2.0 shader included".into()),
                is_adult: Some(false),
                exts: vec!["unitypackage".into(), "zip".into()],
                missing: false,
                unindexed: false,
                outdated: false,
            },
            MockItem {
                id: "5881234".into(),
                title: "Cafe\u{301} Dress キフ\u{309A}フェル".into(),
                shop: "Star-Shop".into(),
                cat_dir: "3D贴图".into(),
                cat_official: Some("3Dモデル".into()),
                cat_override: None,
                sub_official: Some("3Dテクスチャ".into()),
                sub_override: None,
                tags: vec!["キプフェル".into(), "R18".into()],
                desc: Some("High resolution PSD and PNG".into()),
                is_adult: Some(true),
                exts: vec![".zip".into(), "psd".into()],
                missing: true,
                unindexed: false,
                outdated: true,
            },
            MockItem {
                id: "1112223".into(),
                title: "or gate logic tool".into(),
                shop: "White Make Studio".into(),
                cat_dir: "未分类".into(),
                cat_official: None,
                cat_override: None,
                sub_official: None,
                sub_override: None,
                tags: vec!["tool".into()],
                desc: None,
                is_adult: None,
                exts: vec!["rar".into()],
                missing: false,
                unindexed: true,
                outdated: false,
            },
        ]
    }

    #[test]
    fn empty_and_whitespace_match_all() {
        let items = sample_items();
        for q in ["", "   ", "\t\n\u{3000}"] {
            let expr = parse_query(q).unwrap();
            assert_eq!(expr, QueryExpr::MatchAll);
            assert_eq!(expr.filter(&items).len(), items.len());
        }
    }

    #[test]
    fn cjk_and_nfc_nfd_normalization() {
        let items = sample_items();

        let jp = parse_query("tag:キプフェル").unwrap();
        assert_eq!(jp.filter(&items).len(), 2);

        let nfc_cafe = parse_query("name:Café").unwrap();
        let nfd_cafe = parse_query("name:Cafe\u{301}").unwrap();
        assert_eq!(nfc_cafe, nfd_cafe);
        assert_eq!(nfc_cafe.filter(&items).len(), 1);
        assert_eq!(nfc_cafe.filter(&items)[0].id, "5881234");

        let nfc_dakuten = parse_query("キプフェル").unwrap();
        let hits = nfc_dakuten.filter(&items);
        assert_eq!(hits.len(), 2);
    }

    #[test]
    fn empty_normalized_term_never_matches() {
        let items = sample_items();
        for q in ["\"\"", "\"!!!\"", "name:\"---\"", "tag:\"   \"", "id:\"\""] {
            let expr = parse_query(q).unwrap();
            assert!(
                expr.filter(&items).is_empty(),
                "empty normalized query `{q}` must never match"
            );
        }
        let ext_dot = parse_query("ext:\".\"").unwrap();
        assert!(ext_dot.filter(&items).is_empty());
    }

    #[test]
    fn logical_precedence_and_or_not_parens() {
        let items = sample_items();

        let lower_or = parse_query("or gate").unwrap();
        assert_eq!(lower_or.filter(&items).len(), 1);
        assert_eq!(lower_or.filter(&items)[0].id, "1112223");

        let upper_or = parse_query("shop:pomumu OR shop:\"White Make\"").unwrap();
        assert_eq!(upper_or.filter(&items).len(), 2);

        let precedence = parse_query("tag:キプフェル age:all OR id:1112223").unwrap();
        let ids: Vec<&str> = precedence
            .filter(&items)
            .into_iter()
            .map(|i| i.item_id())
            .collect();
        assert_eq!(ids, vec!["9502788", "1112223"]);

        let neg_group = parse_query("tag:キプフェル -(age:adult OR status:unindexed)").unwrap();
        let ids: Vec<&str> = neg_group
            .filter(&items)
            .into_iter()
            .map(|i| i.item_id())
            .collect();
        assert_eq!(ids, vec!["9502788"]);

        let double_neg = parse_query("--id:9502788").unwrap();
        assert_eq!(double_neg.filter(&items).len(), 1);

        let not_a_and_b = parse_query("-age:adult tag:キプフェル").unwrap();
        assert_eq!(not_a_and_b.filter(&items).len(), 1);
        assert_eq!(not_a_and_b.filter(&items)[0].id, "9502788");

        let not_conj = parse_query("-(tag:キプフェル age:adult)").unwrap();
        let ids: Vec<&str> = not_conj
            .filter(&items)
            .into_iter()
            .map(|i| i.item_id())
            .collect();
        assert_eq!(ids, vec!["9502788", "1112223"]);
    }

    #[test]
    fn all_fields_and_aliases() {
        let items = sample_items();

        assert_eq!(
            parse_query("name:\"white make\"")
                .unwrap()
                .filter(&items)
                .len(),
            1
        );
        assert_eq!(
            parse_query("NAME:WhiteMake").unwrap().filter(&items).len(),
            1
        );
        assert_eq!(
            parse_query("shop:Star-Shop").unwrap().filter(&items).len(),
            1
        );

        assert_eq!(parse_query("cat:3D服装").unwrap().filter(&items).len(), 1);
        assert_eq!(
            parse_query("category:3Dモデル")
                .unwrap()
                .filter(&items)
                .len(),
            2
        );
        assert_eq!(parse_query("cat:常用服装").unwrap().filter(&items).len(), 1);

        assert_eq!(
            parse_query("subCategory:3Dテクスチャ")
                .unwrap()
                .filter(&items)
                .len(),
            1
        );
        assert_eq!(parse_query("sub:连衣裙").unwrap().filter(&items).len(), 1);

        assert_eq!(parse_query("desc:lilToon").unwrap().filter(&items).len(), 1);
        assert_eq!(
            parse_query("description:PSD").unwrap().filter(&items).len(),
            1
        );

        assert_eq!(parse_query("age:all").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("age:ADULT").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("age:unknown").unwrap().filter(&items).len(), 1);

        assert_eq!(parse_query("id:9502788").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("id:9502").unwrap().filter(&items).len(), 0);
        assert_eq!(parse_query("9502").unwrap().filter(&items).len(), 1);

        assert_eq!(parse_query("ext:ZIP").unwrap().filter(&items).len(), 2);
        assert_eq!(parse_query("ext:.zip").unwrap().filter(&items).len(), 2);
        assert_eq!(
            parse_query("ext:.unitypackage")
                .unwrap()
                .filter(&items)
                .len(),
            1
        );

        assert_eq!(parse_query("status:ok").unwrap().filter(&items).len(), 1);
        assert_eq!(
            parse_query("status:missing").unwrap().filter(&items).len(),
            1
        );
        assert_eq!(
            parse_query("status:unindexed")
                .unwrap()
                .filter(&items)
                .len(),
            1
        );
        assert_eq!(
            parse_query("status:outdated").unwrap().filter(&items).len(),
            1
        );
    }

    #[test]
    fn bare_matches_across_all_text_fields() {
        let items = sample_items();
        assert_eq!(parse_query("pomumu").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("常用服装").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("3Dテクスチャ").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("连衣裙").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("shader").unwrap().filter(&items).len(), 1);
        assert_eq!(parse_query("未分类").unwrap().filter(&items).len(), 1);
    }

    #[test]
    fn quoted_escapes_and_quoted_or() {
        let item = MockItem {
            id: "1".into(),
            title: "Say \"OR\" Loud".into(),
            ..Default::default()
        };
        let expr = parse_query("\"OR\"").unwrap();
        assert!(expr.matches(&item));
        let escaped = parse_query("name:\"say \\\"or\\\"\"").unwrap();
        assert!(escaped.matches(&item));
    }

    #[test]
    fn syntax_errors_never_panic_and_return_structured_error() {
        let invalid_cases = [
            "\"unclosed phrase",
            "tag:\"unclosed",
            "(tag:foo",
            "tag:foo)",
            "()",
            "-",
            "foo -",
            "foo - bar",
            "(-)",
            "-OR",
            "tag:",
            "tag: foo",
            "(tag:)",
            ":foo",
            "OR",
            "OR foo",
            "foo OR",
            "foo OR OR bar",
            "(foo OR)",
            "unknown:foo",
            "price:100",
            "OR:foo",
            "age:r18",
            "age:\"\"",
            "status:broken",
            "status:\"\"",
        ];

        for bad in invalid_cases {
            let err = parse_query(bad).expect_err(&format!("expected error for `{bad}`"));
            assert!(!err.message.is_empty());
            assert!(!err.expected.is_empty());
            assert!(err.offset <= bad.len());
            assert!(bad.is_char_boundary(err.offset));
        }

        let err = parse_query("tag:a unknown:b").unwrap_err();
        assert_eq!(err.offset, 6);

        let err = parse_query("age:invalid").unwrap_err();
        assert_eq!(err.offset, 4);

        let err = parse_query("status:invalid").unwrap_err();
        assert_eq!(err.offset, 7);

        let err = parse_query("tag:").unwrap_err();
        assert_eq!(err.offset, 4);
    }

    #[test]
    fn deep_nesting_returns_error_instead_of_stack_overflow() {
        let deep_parens = "(".repeat(200) + "a" + &")".repeat(200);
        assert!(parse_query(&deep_parens).is_err());

        let deep_neg = "-".repeat(200) + "a";
        assert!(parse_query(&deep_neg).is_err());
    }

    #[test]
    fn completions_field_values_sorted_and_quoted() {
        let items = sample_items();

        let tags = suggest_completions(&items, "tag:", 4, 10);
        assert_eq!(tags[0].kind, "tag");
        assert_eq!(tags[0].value, "キプフェル");
        assert_eq!(tags[0].count, 2);
        assert_eq!(tags[0].insert_text, "tag:キプフェル");

        let shops = suggest_completions(&items, "shop:white", 10, 10);
        assert_eq!(shops.len(), 1);
        assert_eq!(shops[0].value, "White Make Studio");
        assert_eq!(shops[0].insert_text, "shop:\"White Make Studio\"");

        let neg_tags = suggest_completions(&items, "-tag:キプ", "-tag:キプ".len(), 5);
        assert_eq!(neg_tags.len(), 1);
        assert_eq!(neg_tags[0].insert_text, "-tag:キプフェル");

        let statuses = suggest_completions(&items, "status:", 7, 10);
        assert_eq!(statuses.len(), 4);
        assert!(statuses.iter().any(|c| c.value == "ok" && c.count == 1));
        assert!(
            statuses
                .iter()
                .any(|c| c.value == "missing" && c.count == 1)
        );
        assert!(
            statuses
                .iter()
                .any(|c| c.value == "unindexed" && c.count == 1)
        );
        assert!(
            statuses
                .iter()
                .any(|c| c.value == "outdated" && c.count == 1)
        );

        let ages = suggest_completions(&items, "age:", 4, 10);
        assert_eq!(ages.len(), 3);

        let exts = suggest_completions(&items, "ext:", 4, 10);
        assert_eq!(exts[0].value, "zip");
        assert_eq!(exts[0].count, 2);

        let quoted_shop = suggest_completions(&items, "shop:\"White ", 12, 10);
        assert_eq!(quoted_shop.len(), 1);
        assert_eq!(quoted_shop[0].insert_text, "shop:\"White Make Studio\"");

        let bare_jp = suggest_completions(&items, "キプ", "キプ".len(), 10);
        assert!(
            bare_jp
                .iter()
                .any(|c| c.kind == "tag" && c.value == "キプフェル")
        );

        let cats = suggest_completions(&items, "cat:", 4, 10);
        assert_eq!(cats[0].value, "3Dモデル");
        assert_eq!(cats[0].count, 2);

        let subs = suggest_completions(&items, "sub:", 4, 10);
        assert_eq!(subs.len(), 3);

        let ids = suggest_completions(&items, "id:950", 6, 10);
        assert_eq!(ids.len(), 1);
        assert_eq!(ids[0].value, "9502788");

        let names = suggest_completions(&items, "name:white", 10, 10);
        assert_eq!(names.len(), 1);

        assert!(suggest_completions(&items, "desc:lil", 8, 10).is_empty());
        assert!(suggest_completions(&items, "unknown:x", 9, 10).is_empty());
    }

    #[test]
    fn completions_cursor_safety_and_field_prefix() {
        let items = sample_items();

        let fields = suggest_completions(&items, "", 0, 5);
        assert_eq!(fields.len(), 5);
        assert!(fields.iter().all(|c| c.kind == "field"));

        let cat_prefix = suggest_completions(&items, "cat", 3, 5);
        assert_eq!(cat_prefix[0].kind, "field");
        assert_eq!(cat_prefix[0].insert_text, "cat:");

        let mid_utf8 = suggest_completions(&items, "tag:キプ", 5, 10);
        assert!(!mid_utf8.is_empty());

        let oob = suggest_completions(&items, "tag:キプ", 999, 10);
        assert_eq!(oob.len(), 1);

        let zero_limit = suggest_completions(&items, "tag:", 4, 0);
        assert!(zero_limit.is_empty());

        let mid_query = "tag:キプ shop:pom";
        let at_tag = suggest_completions(&items, mid_query, "tag:キプ".len(), 10);
        assert_eq!(at_tag.len(), 1);
        assert_eq!(at_tag[0].kind, "tag");
    }

    #[test]
    fn completions_deduplicate_per_item() {
        let dup = MockItem {
            id: "1".into(),
            title: "T".into(),
            shop: "S".into(),
            cat_dir: "3D服装".into(),
            cat_official: Some("3D服装".into()),
            cat_override: Some("3D服装".into()),
            tags: vec!["dup".into(), "dup".into()],
            exts: vec![".ZIP".into(), "zip".into()],
            ..Default::default()
        };
        let items = vec![dup];
        let cats = suggest_completions(&items, "cat:", 4, 10);
        assert_eq!(cats.len(), 1);
        assert_eq!(cats[0].count, 1);

        let tags = suggest_completions(&items, "tag:", 4, 10);
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].count, 1);

        let exts = suggest_completions(&items, "ext:", 4, 10);
        assert_eq!(exts.len(), 1);
        assert_eq!(exts[0].count, 1);
    }
}
