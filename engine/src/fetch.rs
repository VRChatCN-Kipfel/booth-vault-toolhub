//! BOOTH 商品元数据：fetch_item JSON / refine_from_json / 价格解析 / 缩略图。

use reqwest::blocking::Client;
use serde::Deserialize;

use crate::cache;
use crate::http::CachedBody;

/// BOOTH 商品 JSON 端点。
pub const ITEM_JSON_URL: &str = "https://booth.pm/ja/items/{id}.json";

/// 商品 JSON 结构（容错字段变动，`#[serde(default)]`）。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ItemJson {
    /// 商品 ID（JSON API 为数字，搜索卡片为字符串，兼容两种）。
    #[serde(deserialize_with = "de_id")]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub price: serde_json::Value,
    pub category: CategoryJson,
    pub shop: ShopJson,
    pub images: Vec<ImageJson>,
    /// 商品标签。真实响应形如 `[{"name":"テンプレート","url":"..."}]`。
    /// 参与来源指纹（`evidence::SourceFields`），故必须解析；缺失时为空表。
    pub tags: Vec<TagJson>,
    #[serde(rename = "variations")]
    pub variations: Vec<VariationJson>,
    /// 是否售罄（关注清单的补货检测依赖它）。
    ///
    /// **`Option` 而非 `bool`**：容器级 `#[serde(default)]` 会把**缺失**字段填成
    /// `false`，也就是「有货」——于是一次字段缺失就被当成一次「补货」，触发假提醒。
    /// 改成 `Option` 后：缺失 → `None`（未知），变动检测只在两侧都 `Some` 时比较。
    ///
    /// 同时容忍 `0`/`1`/`null` 等非 bool 形态（见 `de_stock_flag`）：历史上这些会让
    /// **整个** `ItemJson` 反序列化失败，而它被 organize/search/version-audit 与 GUI 共用。
    #[serde(default, deserialize_with = "de_stock_flag")]
    pub is_sold_out: Option<bool>,
    /// 是否已停止销售（同上）。
    #[serde(default, deserialize_with = "de_stock_flag")]
    pub is_end_of_sale: Option<bool>,
    /// 是否 R-18 成人向商品（宽容反序列化，未知/缺失 → None）。
    #[serde(default, deserialize_with = "de_stock_flag")]
    pub is_adult: Option<bool>,
    /// BOOTH 原始发布时间串（RFC 3339，如 "2025-09-18T03:52:10.000+09:00"）。
    #[serde(default)]
    pub published_at: Option<String>,
    /// 收藏数（热度参考；不参与变动判定，仅作展示依据）。
    pub wish_lists_count: i64,
}

/// 标签对象。只用 `name` 参与指纹，`url` 是纯展示派生字段。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct TagJson {
    pub name: String,
    pub url: String,
}

/// 库存标志的反序列化：`bool` → `Some`；`0`/`1` → `Some(v != 0)`；
/// `null` 或缺失 → `None`；其它形态也一律 `None`，**不让整条记录失败**。
///
/// 为什么不用 `Option<bool>` 直接反序列化：serde 的默认实现对非 bool 形态会整个
/// 报错，而 `ItemJson` 是三端共用的结构，一个字段的形态变化不该让整条商品作废。
///
/// 实现上先解析成 `serde_json::Value` 再转换，而不是手写 Visitor：
/// 手写 Visitor 需要在嵌套泛型里重复声明 `'de`，容易踩「can't use generic
/// parameters from outer item」；用 Value 中转虽然多一次分配，但语义更直白、
/// 不会因 serde 版本细节而编译失败。本字段每件商品只出现两次，代价可忽略。
pub(crate) fn de_stock_flag<'de, D>(d: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(d)?;
    Ok(match v {
        serde_json::Value::Bool(b) => Some(b),
        serde_json::Value::Number(n) => n.as_i64().map(|i| i != 0),
        // null 与其它形态一律「未知」，不让整条记录失败。
        _ => None,
    })
}
/// 店铺对象。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ShopJson {
    pub uuid: String,
    pub name: String,
    pub subdomain: String,
    pub thumbnail_url: String,
    pub url: String,
    pub verified: bool,
}

/// ID 反序列化：数字或字符串均可。
fn de_id<'de, D>(d: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(d)?;
    match v {
        serde_json::Value::Number(n) => Ok(n.to_string()),
        serde_json::Value::String(s) => Ok(s),
        _ => Ok(String::new()),
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct CategoryJson {
    pub name: String,
    pub parent: Option<ParentCategory>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ParentCategory {
    pub name: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ImageJson {
    pub original: String,
    pub resized: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct VariationJson {
    #[serde(deserialize_with = "de_id")]
    pub id: String,
    pub price: Option<i64>,
    pub downloadable: Option<DownloadableJson>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct DownloadableJson {
    #[serde(rename = "no_musics")]
    pub no_musics: Vec<DownloadFileJson>,
    pub musics: Vec<DownloadFileJson>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct DownloadFileJson {
    pub url: String,
    pub name: String,
    pub file_name: String,
    pub file_extension: String,
    /// 人类可读大小（如 "247 KB"），JSON API 为字符串。
    pub file_size: String,
}

/// 严格按 RFC 3339 解析 BOOTH `published_at` 原始串为 Unix 秒；非法或缺失返回 None。
pub fn parse_published_at(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp())
}

/// 解析价格：数字直用 / 字符串剥非数字 / 其他 -1。
pub fn parse_price(price: &serde_json::Value) -> i64 {
    match price {
        serde_json::Value::Number(n) => n.as_i64().unwrap_or(-1),
        serde_json::Value::String(s) => {
            let nums: String = s.chars().filter(|c| c.is_ascii_digit()).collect();
            nums.parse().unwrap_or(0)
        }
        _ => -1,
    }
}

/// 取缩略图：images[0].original 优先，退回 resized。
pub fn thumb_from_json(item: &ItemJson) -> String {
    if let Some(first) = item.images.first() {
        if !first.original.is_empty() {
            return first.original.clone();
        }
        return first.resized.clone();
    }
    String::new()
}

/// 校验并解析商品 JSON 响应体（**纯函数**，不联网，可直接测）。
///
/// **响应体必须校验**，否则错误体会被当成商品：
///   - 解析后 `id` 必须与请求的 id 相符；
///   - `name` 必须非空。
///
/// 历史实现只做 `r.json()`，于是 `{}`、`{"error":"..."}` 会被 serde 解成
/// `ItemJson::default()` 返回 `Ok`，空 id/名的「商品」还会被缓存 6 小时。
///
/// 抽成纯函数是为了：
///   - 可对 `{}` / `{"error":"x"}` / id 不符 / name 空 等毒化样本做单测；
///   - 三端（CLI/MCP/GUI）共享同一套判据，不各写一份。
///
/// 状态码校验留在 [`fetch_item`] 里（只有它持有响应对象），本函数只处理 body。
pub fn parse_item_body(body: &[u8], item_id: &str) -> Result<ItemJson, String> {
    let item: ItemJson = serde_json::from_slice(body)
        .map_err(|e| format!("fetch_item {item_id}: body 不是合法商品 JSON: {e}"))?;
    if item.name.trim().is_empty() {
        return Err(format!(
            "fetch_item {item_id}: 响应缺少商品名（可能是错误体冒充）"
        ));
    }
    if !item.id.is_empty() && item.id != item_id {
        return Err(format!(
            "fetch_item {item_id}: 响应 id 不符（得到 {}）",
            item.id
        ));
    }
    Ok(item)
}

/// 获取商品 JSON。
///
/// **年龄门**：不在此处处理。`adult=t` 由 `session::parse_cookie` 注入 cookie jar，
/// 与用户会话**共存**。历史上这里用显式 `Cookie` 头注入，会让 reqwest 跳过整个
/// jar（`cookie.rs:242`），登录用户的 `_plaza_session_nktz7u` 因此丢失。
///
/// **响应用必须校验**，否则错误体会被当成商品：
///   - 状态码必须 200（`get` 会把 404/500 当正常响应返回）；
///   - 解析后 `id` 必须与请求的 id 相符；
///   - `name` 必须非空。
///
/// 历史实现只做 `r.json()`，于是 `{}`、`{"error":"..."}` 被 serde 解成
/// `ItemJson::default()` 返回 `Ok`，空 id/名的「商品」照样进入评分与整理。
///
/// 错误类型为 `String`：`reqwest::Error` 没有公开构造入口（无 `From<io::Error>`），
/// 若保留它，状态码不符与解析失败就只能谎报成空数据——那是静默错误。
/// 全仓 25 个调用点原本都只用 `Display`/`to_string()`，改类型零改动。
pub fn fetch_item(client: &Client, item_id: &str) -> Result<ItemJson, String> {
    let url = ITEM_JSON_URL.replace("{id}", item_id);
    let mut headers = crate::session::default_headers();
    headers.insert(reqwest::header::ACCEPT, "application/json".parse().unwrap());
    let cache = cache::shared();
    let scope = cache::scope_of(crate::session::session_cookie().as_deref());
    let r = crate::http::get_cached(
        client,
        &url,
        headers,
        cache.as_deref(),
        scope,
        cache::TTL_ITEM,
    )
    .map_err(|e| format!("fetch_item {item_id}: {e}"))?;
    if r.status != 200 {
        return Err(format!(
            "fetch_item {item_id}: 状态码 {}（期望 200），响应体前 120 字：{}",
            r.status,
            String::from_utf8_lossy(&r.body[..r.body.len().min(120)])
        ));
    }
    // 校验与解析共用同一纯函数（#70 的可测性收益），三端判据一致。
    parse_item_body(&r.body, item_id)
}

/// 同上，但保留原始响应载荷（供需要状态码/最终 URL 的调用方使用）。
pub fn fetch_item_raw(client: &Client, item_id: &str) -> Result<CachedBody, String> {
    let url = ITEM_JSON_URL.replace("{id}", item_id);
    let mut headers = crate::session::default_headers();
    headers.insert(reqwest::header::ACCEPT, "application/json".parse().unwrap());
    let cache = cache::shared();
    let scope = cache::scope_of(crate::session::session_cookie().as_deref());
    crate::http::get_cached(
        client,
        &url,
        headers,
        cache.as_deref(),
        scope,
        cache::TTL_ITEM,
    )
    .map_err(|e| format!("fetch_item {item_id}: {e}"))
}

/// 免费可下载文件列表：[(url, filename)]。
///
/// 规则：跳过付费 variation（价格非 0），遍历 no_musics + musics 两组文件。
pub fn free_downloads(item: &ItemJson) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for v in &item.variations {
        if v.price.unwrap_or(0) != 0 {
            continue;
        }
        if let Some(dl) = &v.downloadable {
            for group in [&dl.no_musics, &dl.musics] {
                for f in group {
                    if !f.url.is_empty() {
                        // 文件名优先 name；退回 file_name；再退回占位。
                        let name = if !f.name.is_empty() {
                            f.name.clone()
                        } else if !f.file_name.is_empty() {
                            f.file_name.clone()
                        } else {
                            format!("file_{}", out.len())
                        };
                        out.push((f.url.clone(), name));
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_price_variants() {
        assert_eq!(parse_price(&serde_json::json!(800)), 800);
        assert_eq!(parse_price(&serde_json::json!("¥ 1,200")), 1200);
        assert_eq!(parse_price(&serde_json::json!("")), 0);
        assert_eq!(parse_price(&serde_json::json!(null)), -1);
    }

    #[test]
    fn thumb_prefers_original() {
        let item = ItemJson {
            images: vec![
                ImageJson {
                    original: "https://orig".to_string(),
                    resized: "https://resized".to_string(),
                },
                ImageJson {
                    original: "https://orig2".to_string(),
                    resized: "".to_string(),
                },
            ],
            ..ItemJson::default()
        };
        assert_eq!(thumb_from_json(&item), "https://orig");
    }

    #[test]
    fn thumb_empty_when_no_images() {
        assert_eq!(thumb_from_json(&ItemJson::default()), "");
    }

    #[test]
    fn description_defaults_empty() {
        let item: ItemJson = serde_json::from_value(serde_json::json!({
            "id": 1,
            "name": "n"
        }))
        .unwrap();
        assert!(item.description.is_empty());
        let item: ItemJson = serde_json::from_value(serde_json::json!({
            "id": "2",
            "name": "n",
            "description": "条款原文"
        }))
        .unwrap();
        assert_eq!(item.description, "条款原文");
    }

    // ── 库存标志的三态反序列化（评审 P0-3 的回归）──────────────────

    /// 字段缺失 → `None`（未知），**不是** `false`（有货）。
    ///
    /// 历史实现是裸 `bool` + 容器级 `#[serde(default)]`：缺失被填成 `false`，
    /// 于是一次字段缺失就被关注清单当成「补货」。
    #[test]
    fn stock_fields_missing_is_none() {
        let item: ItemJson = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "n"
        }))
        .unwrap();
        assert_eq!(item.is_sold_out, None, "缺失必须是未知，不是 false");
        assert_eq!(item.is_end_of_sale, None);
    }

    /// `bool` 正常解析。
    #[test]
    fn stock_fields_bool() {
        let item: ItemJson = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "n", "is_sold_out": true, "is_end_of_sale": false
        }))
        .unwrap();
        assert_eq!(item.is_sold_out, Some(true));
        assert_eq!(item.is_end_of_sale, Some(false));
    }

    /// `0`/`1` 数字形态也要能解析（历史上会让整条记录失败）。
    #[test]
    fn stock_fields_accept_zero_one() {
        let item: ItemJson = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "n", "is_sold_out": 1, "is_end_of_sale": 0
        }))
        .unwrap();
        assert_eq!(item.is_sold_out, Some(true));
        assert_eq!(item.is_end_of_sale, Some(false));
    }

    /// `null` → `None`（未知）。
    #[test]
    fn stock_fields_null_is_none() {
        let item: ItemJson = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "n", "is_sold_out": null
        }))
        .unwrap();
        assert_eq!(item.is_sold_out, None);
    }

    /// **关键**：异常形态不得让整条商品反序列化失败——这个结构被三端共用，
    /// 一个字段的形态变化不该让商品作废。
    #[test]
    fn stock_fields_weird_value_does_not_break_item() {
        let item: ItemJson = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "商品名", "is_sold_out": "maybe"
        }))
        .expect("异常形态不应让整条记录失败");
        assert_eq!(item.is_sold_out, None, "无法判定时应为未知");
        assert_eq!(item.name, "商品名", "其它字段必须完好");
    }

    #[test]
    fn free_downloads_filters_paid_and_collects() {
        let item = ItemJson {
            variations: vec![
                VariationJson {
                    price: Some(500),
                    downloadable: Some(DownloadableJson {
                        no_musics: vec![DownloadFileJson {
                            url: "https://paid".to_string(),
                            name: "paid.zip".to_string(),
                            ..DownloadFileJson::default()
                        }],
                        musics: vec![],
                    }),
                    ..VariationJson::default()
                },
                VariationJson {
                    price: Some(0),
                    downloadable: Some(DownloadableJson {
                        no_musics: vec![DownloadFileJson {
                            url: "https://free1".to_string(),
                            name: "free1.zip".to_string(),
                            ..DownloadFileJson::default()
                        }],
                        musics: vec![DownloadFileJson {
                            url: "https://free2".to_string(),
                            name: "".to_string(),
                            ..DownloadFileJson::default()
                        }],
                    }),
                    ..VariationJson::default()
                },
            ],
            ..ItemJson::default()
        };
        let files = free_downloads(&item);
        assert_eq!(
            files,
            vec![
                ("https://free1".to_string(), "free1.zip".to_string()),
                ("https://free2".to_string(), "file_1".to_string()),
            ]
        );
    }

    // ── parse_item_body：毒化样本（评审 P0-4 的回归）─────────────
    //
    // 历史实现只做 `r.json()`：`{}`、`{"error":"x"}` 会被 serde 解成
    // `ItemJson::default()` 返回 `Ok`，空 id/名的「商品」照样进入评分与整理。

    /// 空对象不得成为商品。
    #[test]
    fn parse_item_rejects_empty_object() {
        let err = parse_item_body(b"{}", "123").expect_err("空对象必须被拒");
        assert!(err.contains("缺少商品名"), "实际：{err}");
    }

    /// 错误体不得成为商品。
    #[test]
    fn parse_item_rejects_error_json() {
        let err = parse_item_body(br#"{"error":"not found"}"#, "123").expect_err("错误体必须被拒");
        assert!(err.contains("缺少商品名"), "实际：{err}");
    }

    /// id 不符必须被拒（防止串号）。
    #[test]
    fn parse_item_rejects_id_mismatch() {
        let body = r#"{"id":"999","name":"某商品"}"#.as_bytes();
        let err = parse_item_body(body, "123").expect_err("id 不符必须被拒");
        assert!(err.contains("id 不符"), "实际：{err}");
    }

    /// 非 JSON 必须被拒。
    #[test]
    fn parse_item_rejects_non_json() {
        let err = parse_item_body(b"<html>login</html>", "123").expect_err("HTML 必须被拒");
        assert!(err.contains("不是合法商品 JSON"), "实际：{err}");
    }

    /// 正常商品必须通过。
    #[test]
    fn parse_item_accepts_valid() {
        let body = r#"{"id":"123","name":"キプフェル","price":5500}"#.as_bytes();
        let it = parse_item_body(body, "123").expect("合法商品应通过");
        assert_eq!(it.name, "キプフェル");
        assert_eq!(it.id, "123");
    }

    /// `id` 缺省时不因"不符"被拒（容错：某些响应体不带 id）。
    #[test]
    fn parse_item_tolerates_missing_id() {
        let body = r#"{"name":"某商品"}"#.as_bytes();
        let it = parse_item_body(body, "123").expect("缺 id 不应因不符被拒");
        assert_eq!(it.name, "某商品");
    }

    /// `name` 只有空白同样视为缺失。
    #[test]
    fn parse_item_rejects_blank_name() {
        let err =
            parse_item_body(br#"{"id":"123","name":"   "}"#, "123").expect_err("空白名必须被拒");
        assert!(err.contains("缺少商品名"), "实际：{err}");
    }

    #[test]
    fn item_json_parses_is_adult_and_published_at_tolerantly() {
        let raw = br#"{"id":123,"name":"Test","is_adult":true,"published_at":"2025-09-18T03:52:10.000+09:00"}"#;
        let item = parse_item_body(raw, "123").unwrap();
        assert_eq!(item.is_adult, Some(true));
        assert_eq!(
            item.published_at.as_deref(),
            Some("2025-09-18T03:52:10.000+09:00")
        );
        assert!(parse_published_at(item.published_at.as_deref()).is_some());

        let weird =
            br#"{"id":123,"name":"Test","is_adult":"unexpected","published_at":"not-a-date"}"#;
        let item2 = parse_item_body(weird, "123").unwrap();
        assert_eq!(item2.is_adult, None);
        assert_eq!(parse_published_at(item2.published_at.as_deref()), None);

        let missing = br#"{"id":123,"name":"Test"}"#;
        let item3 = parse_item_body(missing, "123").unwrap();
        assert_eq!(item3.is_adult, None);
        assert_eq!(item3.published_at, None);
        assert_eq!(parse_published_at(None), None);
    }
}
