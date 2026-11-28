//! The lock screen's passcode entry, recognized in an accessibility tree before the bridge types
//! a saved passcode there. Ported from examples/unlock_iphone.rs, including its read before the
//! wake: the keypad's dots are not in the tree, so a keypad is used only when the bridge brought it
//! up itself from a lock screen that showed no passcode entry. Every character goes in over the HID
//! keyboard (the example taps keypad coordinates). Nothing is typed unless SpringBoard alone is in
//! front and its "Enter Passcode" entry is on screen, so the passcode cannot land in a visible
//! field elsewhere.
use serde_json::Value as Json;

const SPRINGBOARD: &str = "com.apple.springboard";
const TITLES: [&str; 3] = ["Enter Passcode", "输入密码", "輸入密碼"];
const SUBMIT: [&str; 8] = ["OK", "Done", "Enter", "好", "完成", "确定", "確定", "好的"];

/// What the lock screen offers for entering a passcode, read from one accessibility tree.
#[derive(Debug, PartialEq)]
pub enum Entry {
    /// The numeric keypad: each digit's centre and the key that submits (OK), in screen points.
    Keypad {
        digits: [(f64, f64); 10],
        submit: Option<(f64, f64)>,
    },
    /// The passcode field (a SecureTextField) with nothing in it.
    EmptyField,
}

#[derive(Debug, PartialEq)]
pub struct Screen {
    pub width: f64,
    pub height: f64,
    pub entry: Entry,
}

/// iOS's 4- and 6-digit codes submit themselves on the keypad; every other passcode needs Return.
pub fn submits_itself(pin: &str) -> bool {
    (pin.len() == 4 || pin.len() == 6) && pin.bytes().all(|c| c.is_ascii_digit())
}

/// A passcode the HID keyboard can type: 4 to 128 printable US-ASCII characters.
pub fn valid(pin: &str) -> bool {
    (4..=128).contains(&pin.len()) && pin.bytes().all(|c| (0x20..=0x7e).contains(&c))
}

fn text<'a>(element: &'a Json, key: &str) -> &'a str {
    element.get(key).and_then(Json::as_str).unwrap_or("").trim()
}

fn frame(element: &Json) -> Option<(f64, f64, f64, f64)> {
    let f = element.get("frame")?;
    let n = |k: &str| f.get(k).and_then(Json::as_f64);
    Some((n("x")?, n("y")?, n("width")?, n("height")?))
}

/// The centre of an element that lies wholly on the screen.
fn on_screen(element: &Json, width: f64, height: f64) -> Option<(f64, f64)> {
    let (x, y, w, h) = frame(element)?;
    (w > 0.0 && h > 0.0 && x >= 0.0 && y >= 0.0 && x + w <= width + 0.5 && y + h <= height + 0.5)
        .then_some((x + w / 2.0, y + h / 2.0))
}

/// Reads the lock screen's passcode entry from a tree, or says why it is not confirmed. Nothing is
/// entered unless SpringBoard alone is in front, its "Enter Passcode" title is shown, and either a
/// complete keypad with no passcode field holding text, or an empty passcode field, is on screen.
pub fn lock_screen(tree: &Json) -> std::result::Result<Screen, &'static str> {
    let front = tree
        .get("foreground_app")
        .ok_or("the app in front is not known")?;
    if front.get("bundle_id").and_then(Json::as_str) != Some(SPRINGBOARD) {
        return Err("the app in front is not the lock screen");
    }
    let elements = tree
        .get("elements")
        .and_then(Json::as_array)
        .ok_or("no accessibility elements")?;
    let root = elements
        .iter()
        .find(|e| text(e, "role") == "Application")
        .ok_or("no screen size")?;
    let (_, _, width, height) = frame(root).ok_or("no screen size")?;
    if width < 2.0 || height < 2.0 {
        return Err("no screen size");
    }
    // The lock screen's own parts share a container below SpringBoard's root; a notification's text
    // that reads "Enter Passcode" sits in another one and does not count as the title.
    let ancestors = |mut i: usize| {
        let mut up = vec![];
        for _ in 0..elements.len() {
            let Some(parent) = elements[i].get("parent").and_then(Json::as_u64) else {
                break;
            };
            let parent = parent as usize;
            if parent >= elements.len() {
                break;
            }
            if elements[parent]
                .get("depth")
                .and_then(Json::as_u64)
                .unwrap_or(0)
                > 0
            {
                up.push(parent);
            }
            i = parent;
        }
        up
    };
    let mut titles = vec![];
    let mut digits: [Option<(f64, f64, usize)>; 10] = [None; 10];
    let mut duplicate = false;
    let mut submit = None;
    let mut fields = vec![];
    for (i, e) in elements.iter().enumerate() {
        let role = text(e, "role");
        let label = text(e, "label");
        let enabled = e.get("enabled").and_then(Json::as_bool) != Some(false);
        if role == "StaticText" && TITLES.iter().any(|t| label.eq_ignore_ascii_case(t)) {
            titles.push(i);
        }
        if (role == "Button" || role == "Key") && enabled {
            let mut chars = label.chars();
            if let (Some(d @ '0'..='9'), next) = (chars.next(), chars.next()) {
                if matches!(next, None | Some(',') | Some(' ')) {
                    if let Some((x, y)) = on_screen(e, width, height) {
                        let slot = &mut digits[d as usize - '0' as usize];
                        duplicate |= slot.is_some();
                        *slot = Some((x, y, i));
                    }
                }
            } else if SUBMIT.contains(&label) {
                submit = submit.or(on_screen(e, width, height).map(|(x, y)| (x, y, i)));
            }
        }
        if role == "SecureTextField" && on_screen(e, width, height).is_some() {
            let value = text(e, "value");
            let empty = value.is_empty() || value == text(e, "placeholder");
            let focused = e.get("focused").and_then(Json::as_bool) == Some(true);
            fields.push((i, empty, focused));
        }
    }
    if fields.iter().any(|&(_, empty, _)| !empty) {
        return Err("the passcode field already holds text");
    }
    if titles.is_empty() {
        return Err("the lock screen's passcode entry is not shown");
    }
    let with_title = |i: usize| {
        let mine = ancestors(i);
        titles
            .iter()
            .any(|&t| ancestors(t).iter().any(|a| mine.contains(a)))
    };
    if !duplicate && digits.iter().all(Option::is_some) {
        let digits = digits.map(|d| d.unwrap());
        if !digits.iter().all(|&(_, _, i)| with_title(i)) {
            return Err("the keypad is not part of the lock screen's passcode entry");
        }
        let submit = submit
            .filter(|&(_, _, i)| with_title(i))
            .map(|(x, y, _)| (x, y));
        return Ok(Screen {
            width,
            height,
            entry: Entry::Keypad {
                digits: digits.map(|(x, y, _)| (x, y)),
                submit,
            },
        });
    }
    match fields.as_slice() {
        [(i, _, focused)] => {
            if !with_title(*i) {
                return Err("the passcode field is not part of the lock screen's passcode entry");
            }
            if !focused {
                return Err("the passcode field does not have the keyboard");
            }
            Ok(Screen {
                width,
                height,
                entry: Entry::EmptyField,
            })
        }
        _ => Err("no empty passcode entry is on screen"),
    }
}

/// What the screen before the wake allows.
#[derive(Debug, PartialEq)]
pub enum Before {
    /// The lock screen's empty passcode field already has the keyboard: type without waking.
    FieldReady,
    /// Press Home to bring up a fresh passcode entry. The keypad may be used afterwards only when
    /// this read showed for certain that no entry was up, since a keypad's dots are not in the tree.
    Wake { keypad_allowed: bool },
}

/// Decides from the tree read before the wake (None when it could not be read) whether the
/// passcode entry may be brought up and used. An entry already up is refused unless it is an empty
/// field: a keypad then may hold digits someone typed, and the passcode would be appended to them.
pub fn before_wake(tree: Option<&Json>) -> std::result::Result<Before, &'static str> {
    let Some(tree) = tree else {
        return Ok(Before::Wake {
            keypad_allowed: false,
        });
    };
    if !springboard_in_front(tree) {
        return Err("the app in front is not the lock screen");
    }
    match lock_screen(tree) {
        Ok(Screen {
            entry: Entry::EmptyField,
            ..
        }) => Ok(Before::FieldReady),
        Ok(_) => Err(
            "the passcode keypad was already up and may hold digits typed before; lock the iPhone (press_button lock) and call enter_passcode again, which brings up a fresh passcode entry itself",
        ),
        Err(why @ "the passcode field already holds text") => Err(why),
        Err(_) if title_shown(tree) => Err(
            "the passcode entry was already up and may hold digits typed before; lock the iPhone (press_button lock) and call enter_passcode again, which brings up a fresh passcode entry itself",
        ),
        Err(_) => Ok(Before::Wake {
            keypad_allowed: true,
        }),
    }
}

/// Checks the passcode entry the wake brought up before anything is typed there, and returns it.
pub fn after_wake(tree: &Json, keypad_allowed: bool) -> std::result::Result<Entry, &'static str> {
    match lock_screen(tree)?.entry {
        Entry::Keypad { .. } if !keypad_allowed => Err(
            "the screen before the wake could not be read, so the keypad may hold digits typed before",
        ),
        entry => Ok(entry),
    }
}

/// Whether Return must follow the passcode: a passcode field always waits for it, and the keypad
/// submits 4- and 6-digit codes by itself but waits for OK (Return) after any other.
pub fn needs_return(entry: &Entry, pin: &str) -> bool {
    match entry {
        Entry::EmptyField => true,
        Entry::Keypad { .. } => !submits_itself(pin),
    }
}

/// Whether any "Enter Passcode" title is on SpringBoard's screen, complete entry or not.
fn title_shown(tree: &Json) -> bool {
    tree.get("elements")
        .and_then(Json::as_array)
        .is_some_and(|elements| {
            elements.iter().any(|e| {
                text(e, "role") == "StaticText"
                    && TITLES
                        .iter()
                        .any(|t| text(e, "label").eq_ignore_ascii_case(t))
            })
        })
}

/// Whether SpringBoard is still the app in front, checked before Return is pressed.
pub fn springboard_in_front(tree: &Json) -> bool {
    tree.get("foreground_app")
        .and_then(|f| f.get("bundle_id"))
        .and_then(Json::as_str)
        == Some(SPRINGBOARD)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // SpringBoard's root (0), the passcode entry's container (1) with its title, and `extra` in it.
    fn tree(front: &str, extra: Vec<Json>) -> Json {
        let mut elements = vec![
            json!({"role":"Application","label":"SpringBoard","depth":0,"parent":null,
                "frame":{"x":0,"y":0,"width":402,"height":874}}),
            json!({"role":"Other","depth":1,"parent":0,"frame":{"x":0,"y":0,"width":402,"height":874}}),
            json!({"role":"StaticText","label":"Enter Passcode","depth":2,"parent":1,
                "frame":{"x":100,"y":150,"width":200,"height":30}}),
        ];
        for mut e in extra {
            if e.get("parent").is_none() {
                e["parent"] = json!(1);
                e["depth"] = json!(2);
            }
            elements.push(e);
        }
        json!({"foreground_app":{"bundle_id":front},"elements":elements})
    }

    fn keypad(with_ok: bool) -> Vec<Json> {
        let mut keys: Vec<Json> = (0..10)
            .map(|d| json!({"role":"Button","label":if d == 2 { "2, ABC".to_string() } else { d.to_string() },
                "frame":{"x":50 + (d % 3) * 100,"y":300 + (d / 3) * 90,"width":80,"height":80}}))
            .collect();
        if with_ok {
            keys.push(json!({"role":"Button","label":"OK","frame":{"x":250,"y":660,"width":80,"height":80}}));
        }
        keys
    }

    fn field(value: &str) -> Json {
        json!({"role":"SecureTextField","value":value,"placeholder":"Passcode","focused":true,
            "frame":{"x":50,"y":250,"width":300,"height":44}})
    }

    /// A notification banner: its own container (index 3 once added first) and a child in it.
    fn banner(child: Json) -> Vec<Json> {
        let mut child = child;
        child["parent"] = json!(3);
        child["depth"] = json!(2);
        vec![
            json!({"role":"Other","depth":1,"parent":0,"frame":{"x":0,"y":0,"width":402,"height":120}}),
            json!({"role":"StaticText","label":"Enter Passcode","depth":2,"parent":3,
                "frame":{"x":10,"y":10,"width":200,"height":30}}),
            child,
        ]
    }

    #[test]
    fn an_empty_field_on_the_lock_screen_is_the_passcode_entry() {
        let screen = lock_screen(&tree(SPRINGBOARD, vec![field("")])).unwrap();
        assert_eq!(screen.entry, Entry::EmptyField);
        let placeholder = lock_screen(&tree(SPRINGBOARD, vec![field("Passcode")])).unwrap();
        assert_eq!(placeholder.entry, Entry::EmptyField);
    }

    #[test]
    fn a_complete_keypad_on_the_lock_screen_is_the_passcode_entry() {
        let screen = lock_screen(&tree(SPRINGBOARD, keypad(true))).unwrap();
        assert!(matches!(
            screen.entry,
            Entry::Keypad {
                submit: Some(_),
                ..
            }
        ));
        let no_ok = lock_screen(&tree(SPRINGBOARD, keypad(false))).unwrap();
        assert!(matches!(no_ok.entry, Entry::Keypad { submit: None, .. }));
        let mut short = keypad(true);
        short.remove(5);
        assert!(lock_screen(&tree(SPRINGBOARD, short)).is_err());
        let mut twice = keypad(true);
        twice.push(
            json!({"role":"Button","label":"7","frame":{"x":10,"y":10,"width":20,"height":20}}),
        );
        assert!(lock_screen(&tree(SPRINGBOARD, twice)).is_err());
    }

    #[test]
    fn nothing_is_entered_anywhere_but_an_empty_lock_screen_entry() {
        // Another app in front, even with a secure field: the passcode would land in that app.
        assert!(lock_screen(&tree("com.tencent.xin", vec![field("")])).is_err());
        assert!(lock_screen(&json!({"elements":[]})).is_err());
        // Text already in the field.
        assert!(lock_screen(&tree(SPRINGBOARD, vec![field("••")])).is_err());
        assert!(
            lock_screen(&tree(
                SPRINGBOARD,
                [keypad(true), vec![field("•")]].concat()
            ))
            .is_err()
        );
        // No passcode title: SpringBoard's Home Screen or a notification.
        let mut no_title = tree(SPRINGBOARD, vec![field("")]);
        no_title["elements"][2]["label"] = json!("Swipe up to open");
        assert!(lock_screen(&no_title).is_err());
        // A field without the keyboard: keys would go elsewhere.
        let mut unfocused = field("");
        unfocused["focused"] = json!(false);
        assert!(lock_screen(&tree(SPRINGBOARD, vec![unfocused])).is_err());
        // The title only in a notification, next to a field outside the passcode entry.
        let message = json!({"role":"StaticText","label":"Your code","frame":{"x":10,"y":50,"width":200,"height":30}});
        let mut fake = tree(SPRINGBOARD, [banner(message), vec![field("")]].concat());
        fake["elements"][2]["label"] = json!("Face ID");
        assert!(lock_screen(&fake).is_err());
        // A field in a notification while the real title shows: not the passcode entry's field.
        let mut elsewhere = tree(SPRINGBOARD, vec![]);
        let mut banner_parts = banner(field(""));
        banner_parts[1]["label"] = json!("Messages");
        elsewhere["elements"]
            .as_array_mut()
            .unwrap()
            .extend(banner_parts);
        assert!(lock_screen(&elsewhere).is_err());
        // A field off the screen does not count.
        let off = json!({"role":"SecureTextField","value":"","frame":{"x":50,"y":900,"width":300,"height":44}});
        assert!(lock_screen(&tree(SPRINGBOARD, vec![off])).is_err());
        // Two fields: which one has focus is not known.
        assert!(lock_screen(&tree(SPRINGBOARD, vec![field(""), field("")])).is_err());
    }

    #[test]
    fn a_keypad_is_used_only_when_the_wake_brought_it_up() {
        // Already up before the wake: its dots are not in the tree, so it may hold digits.
        assert!(before_wake(Some(&tree(SPRINGBOARD, keypad(true)))).is_err());
        // Up but not recognized as complete (a key missing): still refused, never woken over.
        let mut partial = keypad(true);
        partial.remove(3);
        assert!(before_wake(Some(&tree(SPRINGBOARD, partial))).is_err());
        // Text already in the field, or another app in front: refused before any wake.
        assert!(before_wake(Some(&tree(SPRINGBOARD, vec![field("•")]))).is_err());
        assert!(before_wake(Some(&tree("com.apple.mobilesafari", vec![]))).is_err());
        // An empty field that has the keyboard is typed into without a wake.
        assert_eq!(
            before_wake(Some(&tree(SPRINGBOARD, vec![field("")]))),
            Ok(Before::FieldReady)
        );
        // The lock screen without its passcode entry: wake, and the fresh keypad may be used.
        let mut locked = tree(SPRINGBOARD, vec![]);
        locked["elements"][2]["label"] = json!("Swipe up to open");
        let woke = before_wake(Some(&locked)).unwrap();
        assert_eq!(
            woke,
            Before::Wake {
                keypad_allowed: true
            }
        );
        assert!(matches!(
            after_wake(&tree(SPRINGBOARD, keypad(true)), true),
            Ok(Entry::Keypad { .. })
        ));
        // Unreadable before the wake: only an empty field may be used afterwards.
        let unknown = before_wake(None).unwrap();
        assert_eq!(
            unknown,
            Before::Wake {
                keypad_allowed: false
            }
        );
        assert!(after_wake(&tree(SPRINGBOARD, keypad(true)), false).is_err());
        assert_eq!(
            after_wake(&tree(SPRINGBOARD, vec![field("")]), false),
            Ok(Entry::EmptyField)
        );
        // The wake must bring up the entry: anything else is refused.
        assert!(after_wake(&locked, true).is_err());
    }

    #[test]
    fn a_passcode_field_always_needs_return_and_the_keypad_only_for_other_lengths() {
        let pad = lock_screen(&tree(SPRINGBOARD, keypad(true))).unwrap().entry;
        assert!(!needs_return(&pad, "1234") && !needs_return(&pad, "813790"));
        assert!(needs_return(&pad, "12345") && needs_return(&pad, "12345678"));
        // A field waits for Return whatever the passcode looks like, digits included.
        assert!(
            needs_return(&Entry::EmptyField, "1234") && needs_return(&Entry::EmptyField, "813790")
        );
        assert!(needs_return(&Entry::EmptyField, "Bear 2 honey!"));
    }

    #[test]
    fn four_and_six_digit_codes_submit_themselves() {
        assert!(submits_itself("1234") && submits_itself("813790"));
        assert!(!submits_itself("12345") && !submits_itself("abcd") && !submits_itself("1234567"));
    }

    #[test]
    fn passcode_validation_accepts_printable_ascii_of_four_to_128() {
        assert!(valid("1234") && valid("Bear 2 honey!") && valid(&"x".repeat(128)));
        assert!(!valid("123") && !valid(&"x".repeat(129)));
        assert!(!valid("123\n") && !valid("pass\tword") && !valid("密码1234"));
    }

    #[test]
    fn every_valid_passcode_character_maps_to_a_hid_key() {
        for c in 0x20u8..=0x7e {
            assert!(
                crate::char_usage(c as char).is_ok(),
                "no key for {:?}",
                c as char
            );
        }
    }
}
