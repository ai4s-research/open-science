//! The screens the terminal host sends a view that opens partway through a
//! recording (terminal-recordings/*.json: real output of Claude Code, vim,
//! less and zsh, and a program scrolling inside a region, with the resizes
//! made while it ran).
//!
//! This side checks each recording still gives the screens saved next to it;
//! the window's side (apps/desktop/src/components/terminal/terminalScreen
//! .parity.test.ts) checks that xterm, drawing a saved screen and then the
//! rest of the recording, ends where the whole recording takes it. After a
//! change to terminal_screen.rs, save the new screens with
//! `UPDATE_SCREENS=1 cargo test -p osd-core --test terminal_screens`, and run
//! the window's side on them.

use base64::Engine;
use osd_core::termd::take_utf8;
use osd_core::terminal_screen::Screen;
use serde_json::{json, Value};
use std::path::Path;

/// Where a recording is cut: this many times along it, and after each resize.
const CUTS: usize = 16;

enum Event {
    Output(String),
    Resize(u16, u16),
}

fn events(path: &Path) -> Vec<Event> {
    let recording: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut pending = Vec::new();
    recording
        .iter()
        .map(|e| match e.get("b64") {
            Some(b64) => {
                pending.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(b64.as_str().unwrap())
                        .unwrap(),
                );
                Event::Output(take_utf8(&mut pending))
            }
            None => {
                let size = &e["resize"];
                Event::Resize(
                    size[0].as_u64().unwrap() as u16,
                    size[1].as_u64().unwrap() as u16,
                )
            }
        })
        .collect()
}

/// The screen at each cut: `at` characters of output and `resized` resizes in.
fn screens(events: &[Event]) -> Vec<Value> {
    let total: usize = events
        .iter()
        .map(|e| {
            if let Event::Output(t) = e {
                t.chars().count()
            } else {
                0
            }
        })
        .sum();
    let every = total / CUTS + 1;
    let Some(Event::Resize(cols, rows)) = events.first() else {
        panic!("a recording starts with its size")
    };
    let mut screen = Screen::new(*cols, *rows);
    let mut out = Vec::new();
    let cut = |screen: &Screen, at: usize, resized: usize| {
        let (cols, rows) = screen.size();
        json!({ "at": at, "resized": resized, "cols": cols, "rows": rows, "screen": screen.draw() })
    };
    let (mut at, mut next, mut resized) = (0, every, 0);
    for event in &events[1..] {
        match event {
            Event::Resize(cols, rows) => {
                screen.resize(*cols, *rows);
                resized += 1;
                out.push(cut(&screen, at, resized));
            }
            Event::Output(text) => {
                let mut rest = text.as_str();
                while !rest.is_empty() {
                    let take = rest
                        .char_indices()
                        .nth(next - at)
                        .map_or(rest.len(), |(i, _)| i);
                    screen.feed(&rest[..take]);
                    at += rest[..take].chars().count();
                    rest = &rest[take..];
                    if at == next {
                        out.push(cut(&screen, at, resized));
                        next += every;
                    }
                }
            }
        }
    }
    out.push(cut(&screen, at, resized));
    out
}

#[test]
fn each_recording_gives_the_screens_saved_with_it() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/terminal-recordings");
    let update = std::env::var_os("UPDATE_SCREENS").is_some();
    let mut recordings: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.extension().is_some_and(|x| x == "json")
                && !p.to_string_lossy().ends_with(".screens.json")
        })
        .collect();
    recordings.sort();
    assert!(recordings.len() >= 6, "recordings in {}", dir.display());
    for recording in recordings {
        let saved = recording.with_extension("screens.json");
        let now = Value::Array(screens(&events(&recording)));
        if update {
            std::fs::write(&saved, serde_json::to_string_pretty(&now).unwrap() + "\n").unwrap();
            continue;
        }
        let was: Value = serde_json::from_str(&std::fs::read_to_string(&saved).unwrap_or_default())
            .unwrap_or_else(|_| {
                panic!(
                    "no screens saved for {}: run with UPDATE_SCREENS=1",
                    recording.display()
                )
            });
        for (i, (now, was)) in now
            .as_array()
            .unwrap()
            .iter()
            .zip(was.as_array().unwrap())
            .enumerate()
        {
            assert_eq!(
                now,
                was,
                "{}: cut {i} changed; if on purpose, see the top of this file",
                recording.display()
            );
        }
        assert_eq!(
            now.as_array().unwrap().len(),
            was.as_array().unwrap().len(),
            "{}",
            recording.display()
        );
    }
}
