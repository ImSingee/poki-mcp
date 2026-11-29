//! The lock screen's passcode entry, recognized in an accessibility tree before the bridge types
//! a saved passcode there, and the steps that type it. It presses no wake or Home button and taps no
//! keypad coordinates: the agent brings up the passcode entry with the ordinary tools, and every
//! character goes in over the HID keyboard. Nothing is typed unless SpringBoard alone is in front,
//! a lock-screen passcode prompt is on screen, and either its complete numeric keypad or exactly one
//! empty, focused passcode field is present, so the passcode cannot land in a visible field
//! elsewhere. A passcode field that shows text is refused; a keypad's dots are not in the tree, so
//! digits typed on it before the call cannot be seen (a documented bound: the agent calls
//! enter_passcode right after bringing the entry up). Some phones (seen over RemotePairing on
//! iOS 27) give the accessibility root a pid but no bundle ID; AppService then names the process
//! running as that pid, as get_foreground_app does in the daemon.
use crate::Result;
use serde_json::Value as Json;

const SPRINGBOARD: &str = "com.apple.springboard";
const TITLES: [&str; 3] = ["Enter Passcode", "输入密码", "輸入密碼"];
const PASSCODE_WORDS: [&str; 3] = ["passcode", "密码", "密碼"];
const FIELD_LABELS: [&str; 3] = ["Passcode field", "密码栏", "密碼欄位"];
const SUBMIT: [&str; 8] = ["OK", "Done", "Enter", "好", "完成", "确定", "確定", "好的"];

/// What the lock screen offers for entering a passcode, read from one accessibility tree.
#[derive(Debug, PartialEq)]
pub enum Entry {
    /// The numeric keypad: each digit's centre and the key that submits (OK), in screen points.
    Keypad {
        digits: [(f64, f64); 10],
        submit: Option<(f64, f64)>,
    },
    /// The passcode field (a SecureTextField, or the plain TextField iOS uses on the cover) with
    /// nothing in it.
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

/// A lock-screen prompt for the passcode: exactly one of the titles iOS has used, or a sentence
/// that names the passcode in one of the localizations seen on the lock screen.
fn passcode_prompt(label: &str) -> bool {
    if TITLES.iter().any(|t| label.eq_ignore_ascii_case(t)) {
        return true;
    }
    let folded = label.to_lowercase();
    PASSCODE_WORDS
        .iter()
        .any(|word| folded.contains(&word.to_lowercase()))
}

/// The accessibility names iOS uses for the lock screen's passcode field.
fn passcode_field_label(label: &str) -> bool {
    FIELD_LABELS
        .iter()
        .any(|known| label.eq_ignore_ascii_case(known))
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

const NOT_LOCK_SCREEN: &str = "the app in front is not the lock screen";

/// The app in front as the tree names it: by bundle ID, or only by its accessibility root's pid.
#[derive(Debug, PartialEq)]
enum Front<'a> {
    Bundle(&'a str),
    Pid(u32),
}

fn front(tree: &Json) -> std::result::Result<Front<'_>, &'static str> {
    let front = tree
        .get("foreground_app")
        .filter(|front| front.is_object())
        .ok_or("the app in front is not known")?;
    if let Some(bundle_id) = front
        .get("bundle_id")
        .and_then(Json::as_str)
        .filter(|id| !id.is_empty())
    {
        return Ok(Front::Bundle(bundle_id));
    }
    front
        .get("pid")
        .and_then(Json::as_u64)
        .and_then(|pid| u32::try_from(pid).ok())
        .map(Front::Pid)
        .ok_or("the app in front is not known")
}

/// SpringBoard's executable as AppService reports it. SpringBoard is not an installed app, so
/// AppService has no bundle ID for it; the daemon's get_foreground_app matches the same paths.
fn springboard_executable(path: &str) -> bool {
    path == "SpringBoard" || path.ends_with("/SpringBoard")
}

/// Whether the process AppService reports for a pid (apps::app_for_pid) is SpringBoard: by its
/// bundle ID when AppService knows one, otherwise by its executable. An installed app always has a
/// bundle ID there, so an app's executable named SpringBoard does not pass.
fn springboard_process(app: &Json) -> bool {
    if app.get("running").and_then(Json::as_bool) != Some(true) {
        return false;
    }
    match app.get("bundle_id").and_then(Json::as_str) {
        Some(bundle_id) => bundle_id == SPRINGBOARD,
        None => app
            .get("executable")
            .and_then(Json::as_str)
            .is_some_and(springboard_executable),
    }
}

/// Confirms SpringBoard alone is in front of `tree`: by the tree's bundle ID when it has one,
/// otherwise by asking AppService which process runs as the tree's foreground pid. The pid comes
/// from the same tree whose screen is checked, so the answer is about that screen's app. `known`
/// remembers a pid already confirmed in this call, so the check before Return asks again only if
/// the pid changed.
async fn springboard_in_front<P: Phone>(
    phone: &mut P,
    tree: &Json,
    known: &mut Option<u32>,
) -> std::result::Result<(), &'static str> {
    match front(tree)? {
        Front::Bundle(SPRINGBOARD) => Ok(()),
        Front::Bundle(_) => Err(NOT_LOCK_SCREEN),
        Front::Pid(pid) if *known == Some(pid) => Ok(()),
        Front::Pid(pid) => {
            let app = phone
                .app_for_pid(pid)
                .await
                .ok_or("the app in front could not be identified")?;
            if !springboard_process(&app) {
                return Err(NOT_LOCK_SCREEN);
            }
            *known = Some(pid);
            Ok(())
        }
    }
}

/// Reads the lock screen's passcode entry from a tree, or says why it is not confirmed. Nothing is
/// entered unless a passcode prompt is shown, and either a complete keypad with no passcode field
/// holding text, or exactly one empty passcode field with focus, is on screen. Which app is in
/// front is checked separately, by springboard_in_front, before this.
pub fn passcode_entry(tree: &Json) -> std::result::Result<Screen, &'static str> {
    let elements = tree
        .get("elements")
        .and_then(Json::as_array)
        .ok_or("no accessibility elements")?;
    let (root_index, root) = elements
        .iter()
        .enumerate()
        .find(|(_, e)| text(e, "role") == "Application")
        .ok_or("no screen size")?;
    let (_, _, width, height) = frame(root).ok_or("no screen size")?;
    if width < 2.0 || height < 2.0 {
        return Err("no screen size");
    }
    // The lock screen's own parts share a container below SpringBoard's root; a notification's text
    // that names the passcode sits in another one and does not count as the prompt. On the cover
    // iOS 27 shows before the keypad, the prompt and field are direct children of the root; those
    // direct children count as one container.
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
    let direct_child =
        |i: usize| elements[i].get("parent").and_then(Json::as_u64) == Some(root_index as u64);
    let share_container = |a: usize, b: usize| {
        let mine = ancestors(a);
        let theirs = ancestors(b);
        mine.iter().any(|ancestor| theirs.contains(ancestor))
            || (direct_child(a) && direct_child(b))
    };
    let mut prompts = vec![];
    let mut digits: [Option<(f64, f64, usize)>; 10] = [None; 10];
    let mut duplicate = false;
    let mut submit = None;
    let mut fields = vec![];
    for (i, e) in elements.iter().enumerate() {
        let role = text(e, "role");
        let label = text(e, "label");
        let enabled = e.get("enabled").and_then(Json::as_bool) != Some(false);
        if role == "StaticText" && passcode_prompt(label) {
            prompts.push(i);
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
        if matches!(role, "SecureTextField" | "TextField") && on_screen(e, width, height).is_some()
        {
            let value = text(e, "value");
            let empty = value.is_empty() || value == text(e, "placeholder");
            let focused = e.get("focused").and_then(Json::as_bool) == Some(true);
            fields.push((
                i,
                empty,
                focused,
                passcode_field_label(label),
                role == "SecureTextField",
            ));
        }
    }
    if prompts.is_empty() {
        return Err("the lock screen's passcode entry is not shown");
    }
    let with_prompt = |i: usize| prompts.iter().any(|&prompt| share_container(i, prompt));
    let cover_prompt = prompts.iter().any(|&i| direct_child(i));
    let passcode_fields: Vec<(usize, bool, bool)> = fields
        .iter()
        .filter_map(|&(i, empty, focused, known_label, secure)| {
            (known_label
                || (secure && with_prompt(i))
                || (!secure && cover_prompt && direct_child(i) && with_prompt(i)))
            .then_some((i, empty, focused))
        })
        .collect();
    if passcode_fields.iter().any(|&(_, empty, _)| !empty) {
        return Err("the passcode field already holds text");
    }
    if !duplicate && digits.iter().all(Option::is_some) {
        let digits = digits.map(|d| d.unwrap());
        if !digits.iter().all(|&(_, _, i)| with_prompt(i)) {
            return Err("the keypad is not part of the lock screen's passcode entry");
        }
        let submit = submit
            .filter(|&(_, _, i)| with_prompt(i))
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
    match passcode_fields.as_slice() {
        [(_, _, focused)] => {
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

/// The phone as the passcode steps use it: tree reads and HID keyboard input, nothing else. No
/// button or touch reaches the phone from here, so the entry the agent brought up stays as it is.
pub(crate) trait Phone {
    /// One accessibility tree read; None when it could not be read.
    async fn read_tree(&mut self) -> Option<Json>;
    /// The process running as a pid, as apps::app_for_pid answers; None when AppService could not
    /// be asked. Read only, like the tree.
    async fn app_for_pid(&mut self, pid: u32) -> Option<Json>;
    async fn type_passcode(&mut self, passcode: &str) -> Result<()>;
    async fn press_return(&mut self) -> Result<()>;
}

/// What typing the passcode did.
#[derive(Debug, PartialEq)]
pub struct Typed {
    pub needs_return: bool,
    pub return_pressed: bool,
}

/// The instruction for a refusal: nothing was typed, and the agent may bring the entry up again.
pub const REFUSED_INSTRUCTION: &str = "Nothing was typed. Bring up the lock screen's passcode entry and call enter_passcode again.";

/// A refusal as the bridge reports it: nothing was typed, for the reason given.
#[derive(Debug)]
pub struct Refusal(pub &'static str);
impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Nothing was entered: {}.", self.0)
    }
}
impl std::error::Error for Refusal {}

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
    let mut springboard = None;
    springboard_in_front(phone, &tree, &mut springboard)
        .await
        .map_err(Failure::Refused)?;
    let screen = passcode_entry(&tree).map_err(Failure::Refused)?;
    let needs_return = needs_return(&screen.entry, passcode);
    phone
        .type_passcode(passcode)
        .await
        .map_err(Failure::Failed)?;
    let mut return_pressed = false;
    if needs_return
        && let Some(still) = phone.read_tree().await
        && springboard_in_front(phone, &still, &mut springboard)
            .await
            .is_ok()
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
        let screen = passcode_entry(&tree(SPRINGBOARD, vec![field("")])).unwrap();
        assert_eq!(screen.entry, Entry::EmptyField);
        let placeholder = passcode_entry(&tree(SPRINGBOARD, vec![field("Passcode")])).unwrap();
        assert_eq!(placeholder.entry, Entry::EmptyField);
    }

    #[test]
    fn a_complete_keypad_on_the_lock_screen_is_the_passcode_entry() {
        let screen = passcode_entry(&tree(SPRINGBOARD, keypad(true))).unwrap();
        assert!(matches!(
            screen.entry,
            Entry::Keypad {
                submit: Some(_),
                ..
            }
        ));
        let no_ok = passcode_entry(&tree(SPRINGBOARD, keypad(false))).unwrap();
        assert!(matches!(no_ok.entry, Entry::Keypad { submit: None, .. }));
        let mut short = keypad(true);
        short.remove(5);
        assert!(passcode_entry(&tree(SPRINGBOARD, short)).is_err());
        let mut twice = keypad(true);
        twice.push(
            json!({"role":"Button","label":"7","frame":{"x":10,"y":10,"width":20,"height":20}}),
        );
        assert!(passcode_entry(&tree(SPRINGBOARD, twice)).is_err());
    }

    #[test]
    fn nothing_is_entered_anywhere_but_an_empty_lock_screen_entry() {
        assert!(passcode_entry(&json!({"elements":[]})).is_err());
        // Text already in the field.
        assert!(passcode_entry(&tree(SPRINGBOARD, vec![field("••")])).is_err());
        assert!(
            passcode_entry(&tree(
                SPRINGBOARD,
                [keypad(true), vec![field("•")]].concat()
            ))
            .is_err()
        );
        // No passcode title: SpringBoard's Home Screen or a notification.
        let mut no_title = tree(SPRINGBOARD, vec![field("")]);
        no_title["elements"][2]["label"] = json!("Swipe up to open");
        assert!(passcode_entry(&no_title).is_err());
        // A field without the keyboard: keys would go elsewhere.
        let mut unfocused = field("");
        unfocused["focused"] = json!(false);
        assert!(passcode_entry(&tree(SPRINGBOARD, vec![unfocused])).is_err());
        // The title only in a notification, next to a field outside the passcode entry.
        let message = json!({"role":"StaticText","label":"Your code","frame":{"x":10,"y":50,"width":200,"height":30}});
        let mut fake = tree(SPRINGBOARD, [banner(message), vec![field("")]].concat());
        fake["elements"][2]["label"] = json!("Face ID");
        assert!(passcode_entry(&fake).is_err());
        // A field in a notification while the real title shows: not the passcode entry's field.
        let mut elsewhere = tree(SPRINGBOARD, vec![]);
        let mut banner_parts = banner(field(""));
        banner_parts[1]["label"] = json!("Messages");
        elsewhere["elements"]
            .as_array_mut()
            .unwrap()
            .extend(banner_parts);
        assert!(passcode_entry(&elsewhere).is_err());
        // A field off the screen does not count.
        let off = json!({"role":"SecureTextField","value":"","frame":{"x":50,"y":900,"width":300,"height":44}});
        assert!(passcode_entry(&tree(SPRINGBOARD, vec![off])).is_err());
        // Two fields: which one has focus is not known.
        assert!(passcode_entry(&tree(SPRINGBOARD, vec![field(""), field("")])).is_err());
    }

    #[test]
    fn a_cover_prompt_counts_direct_root_children_as_one_container() {
        let mut cover: Json = serde_json::from_str(include_str!(
            "../tests/fixtures/lock-screen-cover-ios27.json"
        ))
        .unwrap();
        // Even without the well-known 密码栏 label, this field belongs with the prompt because both
        // are direct children of SpringBoard's root on the cover.
        cover["elements"][2]["label"] = json!("Text field");
        assert_eq!(passcode_entry(&cover).unwrap().entry, Entry::EmptyField);
        // The same containment rule recognizes the English cover sentence, not only the exact
        // titles the keypad entry uses.
        cover["elements"][1]["label"] = json!("Swipe up to use Face ID or enter passcode");
        assert_eq!(passcode_entry(&cover).unwrap().entry, Entry::EmptyField);
    }

    #[test]
    fn a_notification_quick_reply_mentioning_passcode_is_not_passcode_entry() {
        let reply = json!({
            "role": "TextField", "label": "Reply", "value": "", "focused": true,
            "frame": {"x": 50, "y": 250, "width": 300, "height": 40}
        });
        let mut parts = banner(reply);
        parts[1]["label"] = json!("Does your passcode still work?");
        let mut fake = tree(SPRINGBOARD, parts);
        fake["elements"][2]["label"] = json!("Face ID");
        assert!(passcode_entry(&fake).is_err());
    }

    #[test]
    fn a_known_passcode_field_label_identifies_the_field_without_the_shared_container() {
        let mut elsewhere = tree(SPRINGBOARD, vec![]);
        let mut banner_parts = banner(field(""));
        banner_parts[1]["label"] = json!("Messages");
        banner_parts[2]["label"] = json!("Passcode field");
        elsewhere["elements"]
            .as_array_mut()
            .unwrap()
            .extend(banner_parts);
        assert_eq!(passcode_entry(&elsewhere).unwrap().entry, Entry::EmptyField);
    }

    #[test]
    fn a_passcode_field_always_needs_return_and_the_keypad_only_for_other_lengths() {
        let pad = passcode_entry(&tree(SPRINGBOARD, keypad(true)))
            .unwrap()
            .entry;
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

    /// A stand-in phone: the trees it answers in turn, AppService's process for each pid, and every
    /// request the steps sent it.
    struct FakePhone {
        trees: Vec<Option<Json>>,
        processes: Vec<(u32, Json)>,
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
        async fn app_for_pid(&mut self, pid: u32) -> Option<Json> {
            self.sent.push(format!("app_for_pid {pid}"));
            self.processes
                .iter()
                .find(|(p, _)| *p == pid)
                .map(|(_, app)| app.clone())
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
            processes: vec![],
            sent: vec![],
        }
    }

    /// The tree as a phone over RemotePairing on iOS 27 reports it: the foreground root carries a
    /// pid and a name, but its bundle ID is null.
    fn by_pid(mut tree: Json, pid: u32) -> Json {
        tree["foreground_app"] = json!({"bundle_id":null,"name":null,"pid":pid,"object_id":"o1"});
        tree
    }

    /// AppService's answers: SpringBoard (no bundle ID, known by its executable), Settings, and an
    /// installed app whose executable happens to be named SpringBoard.
    fn processes() -> Vec<(u32, Json)> {
        vec![
            (
                34,
                json!({"pid":34,"running":true,"bundle_id":null,"name":null,
                "executable":"/System/Library/CoreServices/SpringBoard.app/SpringBoard"}),
            ),
            (
                37,
                json!({"pid":37,"running":true,"bundle_id":null,"name":null,
                "executable":"/System/Library/CoreServices/SpringBoard.app/SpringBoard"}),
            ),
            (
                812,
                json!({"pid":812,"running":true,"bundle_id":"com.apple.Preferences","name":"Settings",
                "executable":"/Applications/Preferences.app/Preferences"}),
            ),
            (
                900,
                json!({"pid":900,"running":true,"bundle_id":"com.example.fake","name":"SpringBoard",
                "executable":"/private/var/containers/Bundle/Application/X/SpringBoard.app/SpringBoard"}),
            ),
            (
                901,
                json!({"pid":901,"running":false,"bundle_id":null,"name":null}),
            ),
        ]
    }

    fn phone_by_pid(trees: Vec<Json>) -> FakePhone {
        FakePhone {
            processes: processes(),
            ..phone(trees)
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
            processes: vec![],
            sent: vec![],
        };
        assert!(matches!(
            enter(&mut unreadable, "1234").await,
            Err(Failure::Refused("the lock screen could not be read"))
        ));
        assert_eq!(unreadable.sent, ["read"]);
    }

    #[tokio::test]
    async fn a_lock_screen_without_a_bundle_id_is_recognized_through_app_service() {
        // The keypad, SpringBoard known only by pid 34: AppService names its executable.
        let mut pad = phone_by_pid(vec![by_pid(tree(SPRINGBOARD, keypad(true)), 34)]);
        let typed = enter(&mut pad, "813790").await.unwrap();
        assert!(!typed.needs_return);
        assert_eq!(pad.sent, ["read", "app_for_pid 34", "type 813790"]);
        // The empty field, then Return: the check before Return finds the same pid already
        // confirmed, so it asks AppService nothing more.
        let mut field_phone = phone_by_pid(vec![
            by_pid(tree(SPRINGBOARD, vec![field("")]), 34),
            by_pid(tree(SPRINGBOARD, vec![field("••••")]), 34),
        ]);
        let typed = enter(&mut field_phone, "1234").await.unwrap();
        assert!(typed.return_pressed);
        assert_eq!(
            field_phone.sent,
            ["read", "app_for_pid 34", "type 1234", "read", "return"]
        );
        // The cover prompt without its passcode field or keypad: SpringBoard is confirmed in
        // front, and the refusal names the missing entry, not the app.
        let mut cover = by_pid(tree(SPRINGBOARD, vec![]), 34);
        cover["elements"][2]["label"] = json!("向上轻扫使用面容ID或输入密码");
        let mut covered = phone_by_pid(vec![cover]);
        assert!(matches!(
            enter(&mut covered, "813790").await,
            Err(Failure::Refused("no empty passcode entry is on screen"))
        ));
        assert_eq!(covered.sent, ["read", "app_for_pid 34"]);
        // AppService naming SpringBoard by its bundle ID passes too.
        let mut named = phone(vec![by_pid(tree(SPRINGBOARD, keypad(true)), 7)]);
        named.processes = vec![(
            7,
            json!({"pid":7,"running":true,"bundle_id":SPRINGBOARD,"executable":"x"}),
        )];
        assert!(enter(&mut named, "813790").await.is_ok());
    }

    #[tokio::test]
    async fn the_real_cover_screen_tree_is_accepted_through_its_passcode_field() {
        let cover: Json = serde_json::from_str(include_str!(
            "../tests/fixtures/lock-screen-cover-ios27.json"
        ))
        .unwrap();
        // The real tree's prompt and field are direct children of SpringBoard's root, the field is
        // a plain TextField named 密码栏, and the alphanumeric keyboard is visible.
        assert_eq!(passcode_entry(&cover).unwrap().entry, Entry::EmptyField);
        let mut after = cover.clone();
        after["elements"][2]["value"] = json!("••••");
        let mut phone = phone_by_pid(vec![cover, after]);
        let typed = enter(&mut phone, "Bear 2 honey!").await.unwrap();
        assert_eq!(
            typed,
            Typed {
                needs_return: true,
                return_pressed: true
            }
        );
        assert_eq!(
            phone.sent,
            [
                "read",
                "app_for_pid 37",
                "type Bear 2 honey!",
                "read",
                "return"
            ]
        );
    }

    #[tokio::test]
    async fn spotlight_on_the_home_screen_is_refused_after_springboard_is_confirmed() {
        let spotlight: Json =
            serde_json::from_str(include_str!("../tests/fixtures/home-screen-spotlight.json"))
                .unwrap();
        assert!(passcode_entry(&spotlight).is_err());
        let mut phone = phone_by_pid(vec![spotlight]);
        match enter(&mut phone, "1234").await {
            Err(Failure::Refused("the lock screen's passcode entry is not shown")) => {}
            other => {
                panic!("Spotlight accepted the passcode or failed for another reason: {other:?}")
            }
        }
        assert_eq!(phone.sent, ["read", "app_for_pid 37"], "nothing typed");
    }

    #[tokio::test]
    async fn another_app_without_a_bundle_id_is_still_refused() {
        for (pid, why) in [
            // Settings in front with a secure field: the passcode would land in Settings.
            (812, NOT_LOCK_SCREEN),
            // An installed app whose executable is named SpringBoard has its own bundle ID.
            (900, NOT_LOCK_SCREEN),
            // The pid is no longer running.
            (901, NOT_LOCK_SCREEN),
            // AppService could not be asked.
            (555, "the app in front could not be identified"),
        ] {
            let mut refused = phone_by_pid(vec![by_pid(tree(SPRINGBOARD, vec![field("")]), pid)]);
            match enter(&mut refused, "1234").await {
                Err(Failure::Refused(reason)) => assert_eq!(reason, why, "pid {pid}"),
                other => panic!("pid {pid}: {other:?}"),
            }
            assert_eq!(
                refused.sent,
                ["read".to_string(), format!("app_for_pid {pid}")]
            );
        }
        // A root with neither a bundle ID nor a pid, or several roots (no foreground_app).
        let mut nameless = tree(SPRINGBOARD, vec![field("")]);
        nameless["foreground_app"] = json!({"bundle_id":null});
        let mut several = tree(SPRINGBOARD, vec![field("")]);
        several["foreground_app"] = Json::Null;
        for unknown in [nameless, several] {
            let mut refused = phone_by_pid(vec![unknown]);
            assert!(matches!(
                enter(&mut refused, "1234").await,
                Err(Failure::Refused("the app in front is not known"))
            ));
            assert_eq!(refused.sent, ["read"]);
        }
    }

    #[tokio::test]
    async fn return_follows_only_while_the_fallback_still_finds_springboard() {
        // Settings came to the front after typing (another pid, no bundle ID): no Return into it.
        let mut moved = phone_by_pid(vec![
            by_pid(tree(SPRINGBOARD, vec![field("")]), 34),
            by_pid(tree(SPRINGBOARD, vec![]), 812),
        ]);
        let typed = enter(&mut moved, "1234").await.unwrap();
        assert!(typed.needs_return && !typed.return_pressed);
        assert_eq!(
            moved.sent,
            [
                "read",
                "app_for_pid 34",
                "type 1234",
                "read",
                "app_for_pid 812"
            ]
        );
        // First known by bundle ID, then only by pid: the check before Return asks AppService.
        let mut later = phone_by_pid(vec![
            tree(SPRINGBOARD, vec![field("")]),
            by_pid(tree(SPRINGBOARD, vec![field("••••")]), 34),
        ]);
        let typed = enter(&mut later, "1234").await.unwrap();
        assert!(typed.return_pressed);
        assert_eq!(
            later.sent,
            ["read", "type 1234", "read", "app_for_pid 34", "return"]
        );
    }
}
