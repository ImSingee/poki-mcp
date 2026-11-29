//! The lock screen's passcode entry, recognized in an accessibility tree before the bridge types
//! a saved passcode there, and the steps that type it. Ported from examples/unlock_iphone.rs,
//! without its wake/Home press and keypad-coordinate taps: the agent brings up the passcode entry
//! with the ordinary tools, and every character goes in over the HID keyboard. Nothing is typed
//! unless SpringBoard alone is in front and its "Enter Passcode" entry is on screen, so the passcode
//! cannot land in a visible field elsewhere. A passcode field that shows text is refused; a keypad's
//! dots are not in the tree, so digits typed on it before the call cannot be seen (a documented
//! bound: the agent calls enter_passcode right after bringing the entry up).
use crate::Result;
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

/// Whether Return must follow the passcode: a passcode field always waits for it, and the keypad
/// submits 4- and 6-digit codes by itself but waits for OK (Return) after any other.
pub fn needs_return(entry: &Entry, pin: &str) -> bool {
    match entry {
        Entry::EmptyField => true,
        Entry::Keypad { .. } => !submits_itself(pin),
    }
}

/// Whether SpringBoard is still the app in front, checked before Return is pressed.
pub fn springboard_in_front(tree: &Json) -> bool {
    tree.get("foreground_app")
        .and_then(|f| f.get("bundle_id"))
        .and_then(Json::as_str)
        == Some(SPRINGBOARD)
}

/// The phone as the passcode steps use it: tree reads and HID keyboard input, nothing else. No
/// button or touch reaches the phone from here, so the entry the agent brought up stays as it is.
pub(crate) trait Phone {
    /// One accessibility tree read; None when it could not be read.
    async fn read_tree(&mut self) -> Option<Json>;
    async fn type_passcode(&mut self, passcode: &str) -> Result<()>;
    async fn press_return(&mut self) -> Result<()>;
}

/// What typing the passcode did.
#[derive(Debug, PartialEq)]
pub struct Typed {
    pub needs_return: bool,
    pub return_pressed: bool,
}

/// Why nothing was entered, or the failure after typing began.
#[derive(Debug)]
pub enum Failure {
    Refused(&'static str),
    Failed(Box<dyn std::error::Error + Send + Sync>),
}

/// Types the saved passcode into the lock screen's passcode entry the agent brought up: an empty
/// passcode field (then Return) or the keypad (Return only for codes other than 4 or 6 digits),
/// after one tree read confirms that entry is in front. Return is pressed only while SpringBoard is
/// still in front: typed text in a field goes nowhere without it.
pub async fn enter<P: Phone>(phone: &mut P, passcode: &str) -> std::result::Result<Typed, Failure> {
    let tree = phone
        .read_tree()
        .await
        .ok_or(Failure::Refused("the lock screen could not be read"))?;
    let screen = lock_screen(&tree).map_err(Failure::Refused)?;
    let needs_return = needs_return(&screen.entry, passcode);
    phone
        .type_passcode(passcode)
        .await
        .map_err(Failure::Failed)?;
    let mut return_pressed = false;
    if needs_return
        && phone
            .read_tree()
            .await
            .is_some_and(|still| springboard_in_front(&still))
    {
        phone.press_return().await.map_err(Failure::Failed)?;
        return_pressed = true;
    }
    Ok(Typed {
        needs_return,
        return_pressed,
    })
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

    /// A stand-in phone: the trees it answers in turn, and every request the steps sent it.
    struct FakePhone {
        trees: Vec<Option<Json>>,
        sent: Vec<String>,
    }

    impl Phone for FakePhone {
        async fn read_tree(&mut self) -> Option<Json> {
            self.sent.push("read".into());
            if self.trees.is_empty() {
                None
            } else {
                self.trees.remove(0)
            }
        }
        async fn type_passcode(&mut self, passcode: &str) -> Result<()> {
            self.sent.push(format!("type {passcode}"));
            Ok(())
        }
        async fn press_return(&mut self) -> Result<()> {
            self.sent.push("return".into());
            Ok(())
        }
    }

    fn phone(trees: Vec<Json>) -> FakePhone {
        FakePhone {
            trees: trees.into_iter().map(Some).collect(),
            sent: vec![],
        }
    }

    #[tokio::test]
    async fn a_keypad_the_agent_brought_up_gets_the_passcode_with_nothing_else_sent() {
        let mut six = phone(vec![tree(SPRINGBOARD, keypad(true))]);
        let typed = enter(&mut six, "813790").await.unwrap();
        assert_eq!(
            typed,
            Typed {
                needs_return: false,
                return_pressed: false
            }
        );
        // One read, then the digits: no button, no wake, no Return.
        assert_eq!(six.sent, ["read", "type 813790"]);
        // A custom numeric code waits for OK, sent as Return while the lock screen stays in front.
        let mut custom = phone(vec![
            tree(SPRINGBOARD, keypad(true)),
            tree(SPRINGBOARD, keypad(true)),
        ]);
        let typed = enter(&mut custom, "24681357").await.unwrap();
        assert!(typed.return_pressed);
        assert_eq!(custom.sent, ["read", "type 24681357", "read", "return"]);
    }

    #[tokio::test]
    async fn an_empty_field_gets_the_passcode_and_return() {
        let mut field_phone = phone(vec![
            tree(SPRINGBOARD, vec![field("")]),
            tree(SPRINGBOARD, vec![field("••••")]),
        ]);
        let typed = enter(&mut field_phone, "1234").await.unwrap();
        assert_eq!(
            typed,
            Typed {
                needs_return: true,
                return_pressed: true
            }
        );
        assert_eq!(field_phone.sent, ["read", "type 1234", "read", "return"]);
        // The lock screen gone after typing: no Return into whatever is in front now.
        let mut gone = phone(vec![
            tree(SPRINGBOARD, vec![field("")]),
            tree("com.apple.mobilesafari", vec![]),
        ]);
        let typed = enter(&mut gone, "Bear 2 honey!").await.unwrap();
        assert!(typed.needs_return && !typed.return_pressed);
        assert_eq!(gone.sent, ["read", "type Bear 2 honey!", "read"]);
    }

    #[tokio::test]
    async fn nothing_is_sent_to_a_field_holding_text_or_anywhere_but_the_entry() {
        for trees in [
            vec![tree(SPRINGBOARD, vec![field("••")])],
            vec![tree(SPRINGBOARD, [keypad(true), vec![field("•")]].concat())],
            vec![tree("com.tencent.xin", vec![field("")])],
        ] {
            let mut refused = phone(trees);
            assert!(matches!(
                enter(&mut refused, "1234").await,
                Err(Failure::Refused(_))
            ));
            assert_eq!(refused.sent, ["read"], "only the read, nothing typed");
        }
        let mut unreadable = FakePhone {
            trees: vec![None],
            sent: vec![],
        };
        assert!(matches!(
            enter(&mut unreadable, "1234").await,
            Err(Failure::Refused("the lock screen could not be read"))
        ));
        assert_eq!(unreadable.sent, ["read"]);
    }
}
