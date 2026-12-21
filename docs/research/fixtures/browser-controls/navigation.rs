// Probe the default and a smaller AfterOptions budget directly in the
// original upstream test module. No production behavior is changed.
#[tokio::test]
async fn synthetic_uncommitted_timing() {
    for (name, custom_ms) in [
        ("none", None),
        ("commit", None),
        ("abort", Some(450)),
        ("abort", Some(1250)),
        ("abort", None),
    ] {
        let (ctx, tab, page, before) = setup(Mode::Ready("complete")).await;
        let mut options = AfterOptions::default();
        if let Some(ms) = custom_ms {
            options.navigation_timeout = Duration::from_millis(ms);
        }
        if name == "commit" {
            navigate(&tab, &page).await;
            tab.load(2);
            assert!(
                page.wait_until(WAIT, WAIT, |p| p
                    .lifecycle_has("top", LoadState::DomContentLoaded))
                    .await
            );
        }
        if name == "abort" {
            tab.start(SHOP);
            assert!(
                page.wait_until(WAIT, WAIT, |p| p.pending_navigation().is_some())
                    .await
            );
            tab.events
                .send(PageEvent::NavigationAborted {
                    frame: FrameId::from("top"),
                })
                .unwrap();
            assert!(
                page.wait_until(WAIT, WAIT, |p| p.pending_navigation().is_none())
                    .await
            );
            assert_eq!(
                started_navigation(&page.events_since(before.seq)),
                (true, false)
            );
        }
        let start = Instant::now();
        let answer = after(&ctx, &page, &before, options).await;
        let elapsed = start.elapsed().as_millis();
        let budget = options.navigation_timeout.as_millis();
        println!(
            "trial {name} budget {budget} elapsed {elapsed} pending {}",
            answer.contains_key("pending")
        );
        assert!(!answer.contains_key("pending"));
        if name == "abort" {
            assert!(elapsed + 10 >= budget);
        } else {
            assert!(elapsed < 1500);
        }
    }
}
