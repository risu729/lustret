//! The deletion of one site's data.

use std::collections::HashSet;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::time::{Instant, sleep};

use crate::POLL;
use crate::browser::{Browser, Lost};

const SETTINGS: &str = "chrome://settings/content/all";
/// How long closed tabs may take to disappear.
const CLOSE_LIMIT: Duration = Duration::from_secs(10);
/// How long Chrome's settings page may take to load.
const LOAD_LIMIT: Duration = Duration::from_secs(10);
/// Longer than the page and then the deletion script may take.
const RESET_LIMIT: Duration = Duration::from_secs(45);
const RESET: &str = include_str!("reset.js");

/// Whether an address belongs to the domain or a host under it. A parser of
/// addresses may reject what Chrome accepts, so look at the host only.
fn under(address: &str, domain: &str) -> bool {
    let address = address.strip_prefix("blob:").unwrap_or(address);
    let Some(("http" | "https", rest)) = address.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = authority.rsplit('@').next().unwrap_or_default();
    let host = host.split(':').next().unwrap_or_default();
    // A host with the root's dot is the same one, but has data of its own.
    let host = host.strip_suffix('.').unwrap_or(host);
    host.strip_suffix(domain)
        .is_some_and(|above| above.is_empty() || above.ends_with('.'))
}

/// Closes the site's tabs. A page that still runs could write again or keep its
/// sessionStorage.
async fn close_site(browser: &mut Browser, domain: &str, wait: Duration) -> Result<bool, Lost> {
    let mut asked = HashSet::new();
    let end = Instant::now() + wait;
    loop {
        // Chrome must still answer after the last wait.
        let answer = Instant::now() + CLOSE_LIMIT;
        let mut pages = browser.pages(answer).await?;
        pages.retain(|page| under(&page.url, domain));
        if pages.is_empty() || Instant::now() > end {
            return Ok(pages.is_empty());
        }
        for page in pages {
            let params = json!({ "targetId": page.id });
            if asked.insert(page.id) {
                // The page can also have closed itself since the list.
                browser
                    .exchange("Target.closeTarget", Some(params), answer)
                    .await?;
            }
        }
        sleep(POLL).await;
    }
}

/// Deletes one site's data as Chrome's own settings page does. Returns whether
/// Chrome confirmed the deletion.
pub async fn clear(browser: &mut Browser, domain: &str) -> Result<bool, Lost> {
    Ok(close_site(browser, domain, CLOSE_LIMIT).await?
        && delete(browser, domain, LOAD_LIMIT).await?)
}

async fn delete(browser: &mut Browser, domain: &str, wait: Duration) -> Result<bool, Lost> {
    let end = Instant::now() + RESET_LIMIT;
    let params = json!({ "url": SETTINGS, "background": true });
    let page: Value = browser
        .call("Target.createTarget", Some(params), end)
        .await?;
    let page = page.get("targetId").and_then(Value::as_str).ok_or(Lost)?;
    let session = browser.attach(page, end).await?;
    let ready = format!("location.href === '{SETTINGS}' && document.readyState === 'complete'");
    let late = Instant::now() + wait;
    let mut loaded = browser.evaluate(&ready, end).await?;
    while !loaded && Instant::now() < late {
        sleep(POLL).await;
        loaded = browser.evaluate(&ready, end).await?;
    }
    let call = format!("{RESET}clearSite({})", Value::from(domain));
    let gone = loaded && browser.evaluate(&call, end).await?;
    browser.detach(&session, end).await?;
    browser.close_page(page, end).await?;
    Ok(gone)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::browser::answered;

    #[test]
    fn finds_the_pages_of_a_domain() {
        for (address, want) in [
            ("https://example.test/", true),
            ("http://a.b.example.test:8080/x", true),
            ("blob:https://app.example.test/id", true),
            ("https://example.test/#/50% off", true),
            ("https://example.test/%zz", true),
            ("https://example.test?x", true),
            ("https://user@example.test:1/", true),
            ("https://example.test./", true),
            ("http://a.example.test.:8080/", true),
            ("https://example.test../", false),
            ("https://other.test/@example.test/", false),
            ("https://other.test/https://example.test/", false),
            ("https://notexample.test/", false),
            ("https://example.test.other.test/", false),
            ("https://other.test/?u=example.test", false),
            ("https://example.test@other.test/", false),
            ("chrome-extension://example/x.html", false),
            ("about:blank", false),
            ("data:text/html,https://example.test", false),
            ("https://[broken/", false),
        ] {
            assert_eq!(under(address, "example.test"), want, "{address}");
        }
    }

    type Seen = Arc<Mutex<Vec<String>>>;

    /// A synthetic Chrome with one tab of the site and one of another site.
    fn chrome(mode: &'static str) -> (Browser, Seen) {
        let seen = Seen::default();
        let methods = seen.clone();
        let (mut open, mut waits) = (true, 0);
        let browser = answered(move |command| {
            let method = command["method"].as_str().unwrap();
            methods.lock().unwrap().push(method.to_owned());
            let mut frames = Vec::new();
            let mut event = |event: Value| frames.push(event.to_string());
            let detached =
                json!({ "method": "Target.detachedFromTarget", "params": { "sessionId": "X" } });
            let gone = matches!(mode, "closed" | "closed before");
            let mut result = json!({ "result": {} });
            match method {
                "Target.getTargets" => {
                    let long = format!("https://other.test/{}", "x".repeat(100 << 10));
                    let mut list = vec![json!({ "targetId": "O", "type": "page", "url": long })];
                    if open {
                        let url = "https://app.example.test/";
                        list.push(json!({ "targetId": "S", "type": "page", "url": url }));
                    }
                    result = json!({ "result": { "targetInfos": list } });
                }
                "Target.closeTarget" if command["params"]["targetId"] == "P" => {
                    if gone {
                        result = json!({ "error": { "code": -32602 } });
                    }
                }
                "Target.closeTarget" => open = mode == "stays",
                "Target.createTarget" => result = json!({ "result": { "targetId": "P" } }),
                "Target.attachToTarget" => {
                    event(json!({ "method": "Target.attachedToTarget", "params": {} }));
                    result = json!({ "result": { "sessionId": "X" } });
                }
                "Target.detachFromTarget" if gone => {
                    result = json!({ "error": { "code": -32602 } });
                }
                "Target.detachFromTarget" => event(detached),
                "Runtime.evaluate" => {
                    let mut refused = false;
                    let expression = command["params"]["expression"].as_str().unwrap();
                    let value = if expression.starts_with("location.href") {
                        waits += 1;
                        json!({ "value": waits > 2 && mode != "never loads" })
                    } else {
                        assert!(expression.ends_with("clearSite(\"example.test\")"));
                        match mode {
                            "remains" => json!({ "value": false }),
                            "throws" => json!({ "type": "object" }),
                            "event" => {
                                let other = json!({ "sessionId": "Y" });
                                event(
                                    json!({ "method": "Target.detachedFromTarget", "params": other }),
                                );
                                event(
                                    json!({ "method": "Inspector.targetCrashed", "sessionId": "Y" }),
                                );
                                json!({ "value": true })
                            }
                            // Chrome does not answer what waits in such a page.
                            "closed" => {
                                event(detached);
                                return frames;
                            }
                            "crashed" => {
                                event(
                                    json!({ "method": "Inspector.targetCrashed", "sessionId": "X" }),
                                );
                                return frames;
                            }
                            // It refuses what comes later.
                            "closed before" => {
                                event(detached);
                                refused = true;
                                Value::Null
                            }
                            _ => json!({ "value": true }),
                        }
                    };
                    result = json!({ "result": { "result": value } });
                    if waits == 1 || refused {
                        result = json!({ "error": { "code": -32000 } });
                    }
                }
                _ => panic!("unexpected {method}"),
            }
            result["id"] = command["id"].clone();
            frames.push(result.to_string());
            frames
        });
        (browser, seen)
    }

    #[tokio::test]
    async fn clears_a_site() {
        let complete = [
            "Target.getTargets",
            "Target.closeTarget",
            "Target.getTargets",
            "Target.createTarget",
            "Target.attachToTarget",
            "Runtime.evaluate",
            "Runtime.evaluate",
            "Runtime.evaluate",
            "Runtime.evaluate",
            "Target.detachFromTarget",
            "Target.closeTarget",
        ];
        for (mode, want) in [
            ("clean", Ok(true)),
            ("remains", Ok(false)),
            ("throws", Ok(false)),
            ("event", Ok(true)),
            // The owner closes Chrome's settings page meanwhile.
            ("closed", Ok(false)),
            ("closed before", Ok(false)),
            ("crashed", Ok(false)),
        ] {
            let (mut browser, seen) = chrome(mode);
            let cleared = clear(&mut browser, "example.test").await;
            assert_eq!(cleared, want, "{mode}");
            if cleared.is_ok() {
                assert_eq!(*seen.lock().unwrap(), complete, "{mode}");
            }
        }
    }

    #[tokio::test]
    async fn gives_up_on_a_settings_page_that_never_loads() {
        let (mut browser, seen) = chrome("never loads");
        let deleted = delete(&mut browser, "example.test", 3 * POLL).await;
        assert_eq!(deleted, Ok(false));
        let seen = seen.lock().unwrap();
        // Its tab does not stay.
        assert_eq!(seen.last().unwrap(), "Target.closeTarget");
    }

    /// Nothing may be deleted while a page of the site can still write.
    #[tokio::test]
    async fn reports_a_page_that_stays() {
        let (mut browser, seen) = chrome("stays");
        assert_eq!(
            close_site(&mut browser, "example.test", 3 * POLL).await,
            Ok(false)
        );
        let seen = seen.lock().unwrap();
        assert_eq!(
            seen.iter()
                .filter(|method| *method == "Target.closeTarget")
                .count(),
            1
        );
    }
}
