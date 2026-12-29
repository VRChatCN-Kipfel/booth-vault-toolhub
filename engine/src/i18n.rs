use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Locale {
    #[default]
    ZhCn,
    Ja,
    En,
}

impl Locale {
    pub fn from_tag(tag: &str) -> Self {
        let norm = tag.trim().to_ascii_lowercase().replace('_', "-");
        if norm == "ja" || norm.starts_with("ja-") {
            Self::Ja
        } else if norm == "en" || norm.starts_with("en-") {
            Self::En
        } else {
            Self::ZhCn
        }
    }

    pub fn as_tag(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::Ja => "ja",
            Self::En => "en",
        }
    }

    fn to_u8(self) -> u8 {
        match self {
            Self::ZhCn => 0,
            Self::Ja => 1,
            Self::En => 2,
        }
    }

    fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::Ja,
            2 => Self::En,
            _ => Self::ZhCn,
        }
    }
}

static CURRENT_LOCALE: AtomicU8 = AtomicU8::new(0);

pub fn set_locale(locale: Locale) {
    CURRENT_LOCALE.store(locale.to_u8(), Ordering::Release);
}

pub fn current_locale() -> Locale {
    Locale::from_u8(CURRENT_LOCALE.load(Ordering::Acquire))
}

pub fn pick_for(
    locale: Locale,
    zh: &'static str,
    ja: &'static str,
    en: &'static str,
) -> &'static str {
    match locale {
        Locale::ZhCn => zh,
        Locale::Ja => ja,
        Locale::En => en,
    }
}

pub fn pick(zh: &'static str, ja: &'static str, en: &'static str) -> &'static str {
    pick_for(current_locale(), zh, ja, en)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct RestoreLocale(Locale);

    impl Drop for RestoreLocale {
        fn drop(&mut self) {
            set_locale(self.0);
        }
    }

    #[test]
    fn from_tag_parses_variants_and_falls_back_to_zh_cn() {
        assert_eq!(Locale::from_tag("zh"), Locale::ZhCn);
        assert_eq!(Locale::from_tag("zh-CN"), Locale::ZhCn);
        assert_eq!(Locale::from_tag("zh-Hans"), Locale::ZhCn);
        assert_eq!(Locale::from_tag("zh_CN"), Locale::ZhCn);
        assert_eq!(Locale::from_tag(" ZH-cn "), Locale::ZhCn);
        assert_eq!(Locale::from_tag("ja"), Locale::Ja);
        assert_eq!(Locale::from_tag("ja-JP"), Locale::Ja);
        assert_eq!(Locale::from_tag("JA_jp"), Locale::Ja);
        assert_eq!(Locale::from_tag("en"), Locale::En);
        assert_eq!(Locale::from_tag("en-US"), Locale::En);
        assert_eq!(Locale::from_tag("EN_gb"), Locale::En);
        assert_eq!(Locale::from_tag(""), Locale::ZhCn);
        assert_eq!(Locale::from_tag("fr-FR"), Locale::ZhCn);
        assert_eq!(Locale::from_tag("unknown"), Locale::ZhCn);
    }

    #[test]
    fn as_tag_roundtrips_canonical_tags() {
        assert_eq!(Locale::ZhCn.as_tag(), "zh-CN");
        assert_eq!(Locale::Ja.as_tag(), "ja");
        assert_eq!(Locale::En.as_tag(), "en");
        for loc in [Locale::ZhCn, Locale::Ja, Locale::En] {
            assert_eq!(Locale::from_tag(loc.as_tag()), loc);
        }
    }

    #[test]
    fn set_locale_and_current_locale_update_process_state() {
        let _restore = RestoreLocale(current_locale());
        set_locale(Locale::Ja);
        assert_eq!(current_locale(), Locale::Ja);
        set_locale(Locale::En);
        assert_eq!(current_locale(), Locale::En);
        set_locale(Locale::ZhCn);
        assert_eq!(current_locale(), Locale::ZhCn);
    }

    #[test]
    fn pick_for_returns_distinct_non_empty_values_per_locale() {
        let zh = pick_for(
            Locale::ZhCn,
            "已取消下载",
            "ダウンロードをキャンセルしました",
            "Download canceled",
        );
        let ja = pick_for(
            Locale::Ja,
            "已取消下载",
            "ダウンロードをキャンセルしました",
            "Download canceled",
        );
        let en = pick_for(
            Locale::En,
            "已取消下载",
            "ダウンロードをキャンセルしました",
            "Download canceled",
        );
        assert!(!zh.is_empty());
        assert!(!ja.is_empty());
        assert!(!en.is_empty());
        assert_ne!(zh, ja);
        assert_ne!(zh, en);
        assert_ne!(ja, en);
    }
}
