//! Masked native credential entry keeps long API keys outside the renderer and preserves exact vault byte limits.

use super::{SecretBytes, VaultError, MAX_SECRET_BYTES};
use std::ptr::{null, null_mut};
use windows_sys::core::w;
use windows_sys::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::SystemServices::SS_NOPREFIX;
use windows_sys::Win32::UI::Controls::{EM_EMPTYUNDOBUFFER, EM_SETLIMITTEXT};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DialogBoxIndirectParamW, EndDialog, GetDlgItem, GetWindowLongPtrW, SendMessageW,
    SetDlgItemTextW, SetWindowLongPtrW, SetWindowTextW, BS_DEFPUSHBUTTON, BS_PUSHBUTTON,
    DLGTEMPLATE, DS_CENTER, DS_MODALFRAME, DS_SETFONT, ES_AUTOHSCROLL, ES_PASSWORD, GWLP_USERDATA,
    IDCANCEL, IDOK, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_GETTEXT, WM_GETTEXTLENGTH, WM_INITDIALOG,
    WM_NCDESTROY, WS_CAPTION, WS_CHILD, WS_EX_CLIENTEDGE, WS_POPUP, WS_SYSMENU, WS_TABSTOP,
    WS_VISIBLE,
};
use zeroize::{Zeroize, Zeroizing};

const KEY_ID: i32 = 1002;
const ERROR_ID: i32 = 1004;
// One sentinel unit past the byte ceiling means native clipping can never become an accepted prefix.
const EDIT_LIMIT: usize = MAX_SECRET_BYTES + 1;
const KEY_STYLE: u32 = WS_CHILD | WS_TABSTOP | ES_PASSWORD as u32 | ES_AUTOHSCROLL as u32;

#[derive(Default)]
struct DialogState {
    outcome: Option<Result<SecretBytes, VaultError>>,
}

/// Run the operating system's modal keyboard loop on the existing blocking prompt worker.
pub(super) fn prompt(provider: &str, label: &str) -> Result<SecretBytes, VaultError> {
    let template = dialog_template(provider, label);
    let mut state = Box::<DialogState>::default();
    // SAFETY: the DWORD-aligned template and boxed state remain alive until the modal dialog is destroyed.
    // No window or callback retains the state pointer after DialogBoxIndirectParamW returns.
    let result = unsafe {
        DialogBoxIndirectParamW(
            GetModuleHandleW(null()),
            template.as_ptr().cast::<DLGTEMPLATE>(),
            null_mut(),
            Some(dialog_proc),
            state.as_mut() as *mut DialogState as LPARAM,
        )
    };
    if result == -1 {
        return Err(VaultError::Unavailable);
    }
    state.outcome.take().unwrap_or(Err(VaultError::Cancelled))
}

/// Keep a Rust panic from unwinding through the Windows callback ABI.
unsafe extern "system" fn dialog_proc(
    dialog: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> isize {
    match std::panic::catch_unwind(|| handle_message(dialog, message, wparam, lparam)) {
        Ok(result) => result,
        Err(_) => {
            finish(dialog, Err(VaultError::Unavailable));
            1
        }
    }
}

/// Handle only native initialization and explicit Save, Cancel or close; dialog navigation stays with Windows.
fn handle_message(dialog: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> isize {
    match message {
        WM_INITDIALOG => {
            // SAFETY: WM_INITDIALOG supplies the boxed state passed to the synchronous modal call.
            // The edit is owned by this dialog and every message below executes on its UI thread.
            unsafe {
                SetWindowLongPtrW(dialog, GWLP_USERDATA, lparam);
                let edit = GetDlgItem(dialog, KEY_ID);
                if edit.is_null() {
                    finish(dialog, Err(VaultError::Unavailable));
                } else {
                    configure_edit(edit);
                    SetFocus(edit);
                }
            }
            0
        }
        WM_COMMAND => match (wparam & 0xffff) as i32 {
            IDOK => {
                // SAFETY: the fixed child identifier belongs to the still-live modal dialog.
                let edit = unsafe { GetDlgItem(dialog, KEY_ID) };
                match read_edit(edit) {
                    Ok(secret) => finish(dialog, Ok(secret)),
                    Err(VaultError::InvalidRequest) => {
                        clear_edit(edit);
                        let text = wide(&format!(
                            "Enter a valid key of at most {MAX_SECRET_BYTES} UTF-8 bytes. Nothing was saved."
                        ));
                        // SAFETY: the message contains no secret, and both controls belong to this live dialog.
                        unsafe {
                            SetDlgItemTextW(dialog, ERROR_ID, text.as_ptr());
                            SetFocus(edit);
                        }
                    }
                    Err(error) => finish(dialog, Err(error)),
                }
                1
            }
            IDCANCEL => {
                finish(dialog, Err(VaultError::Cancelled));
                1
            }
            _ => 0,
        },
        WM_CLOSE => {
            finish(dialog, Err(VaultError::Cancelled));
            1
        }
        WM_DESTROY => {
            // SAFETY: Windows destroys the dialog before its child storage is released.
            clear_edit(unsafe { GetDlgItem(dialog, KEY_ID) });
            0
        }
        WM_NCDESTROY => {
            // SAFETY: clearing the application slot prevents a callback from retaining the boxed state after destruction.
            unsafe {
                SetWindowLongPtrW(dialog, GWLP_USERDATA, 0);
            }
            0
        }
        _ => 0,
    }
}

/// Store the outcome only after clearing native text and undo history; never borrow state across reentrant native calls.
fn finish(dialog: HWND, outcome: Result<SecretBytes, VaultError>) {
    // SAFETY: this callback receives a live dialog. Its state is the Box held by prompt until the modal call ends.
    unsafe {
        clear_edit(GetDlgItem(dialog, KEY_ID));
        let state = GetWindowLongPtrW(dialog, GWLP_USERDATA) as *mut DialogState;
        if !state.is_null() {
            (*state).outcome = Some(outcome);
        }
        EndDialog(dialog, 0);
    }
}

/// Apply the one-unit overflow sentinel to a stock password control, whose normal copy/cut operations stay disabled.
fn configure_edit(edit: HWND) {
    // SAFETY: the caller owns a live EDIT on this thread; the message carries a numeric bound, never secret data.
    unsafe {
        SendMessageW(edit, EM_SETLIMITTEXT, EDIT_LIMIT, 0);
    }
}

/// Clear Windows' edit text and undo state on success, cancellation, validation failure and destruction.
fn clear_edit(edit: HWND) {
    if edit.is_null() {
        return;
    }
    // SAFETY: the caller owns the live EDIT; the empty string has static lifetime and these messages are synchronous.
    unsafe {
        SetWindowTextW(edit, w!(""));
        SendMessageW(edit, EM_EMPTYUNDOBUFFER, 0, 0);
    }
}

/// Extract exactly the native length, refusing clipping, changed lengths and missing terminators before decoding.
fn read_edit(edit: HWND) -> Result<SecretBytes, VaultError> {
    if edit.is_null() {
        return Err(VaultError::Unavailable);
    }
    // SAFETY: the caller owns this live EDIT and all extraction messages execute synchronously on its UI thread.
    let length = unsafe { SendMessageW(edit, WM_GETTEXTLENGTH, 0, 0) };
    let length = usize::try_from(length).map_err(|_| VaultError::InvalidRequest)?;
    if length == 0 || length > MAX_SECRET_BYTES {
        return Err(VaultError::InvalidRequest);
    }
    let mut buffer = Zeroizing::new(vec![0u16; length + 1]);
    // SAFETY: the writable buffer has exactly the capacity given to WM_GETTEXT, including its terminator.
    let copied = unsafe {
        SendMessageW(
            edit,
            WM_GETTEXT,
            buffer.len(),
            buffer.as_mut_ptr() as LPARAM,
        )
    };
    // SAFETY: the same EDIT is still alive; no pump or caller code runs between these synchronous reads.
    let after = unsafe { SendMessageW(edit, WM_GETTEXTLENGTH, 0, 0) };
    if after != length as isize {
        return Err(VaultError::InvalidRequest);
    }
    decode_entry(&mut buffer, length, copied)
}

/// Zero UTF-16 on every result and keep partial UTF-8 in a zeroing owner until SecretBytes takes its exact bytes.
fn decode_entry(
    buffer: &mut [u16],
    length: usize,
    copied: isize,
) -> Result<SecretBytes, VaultError> {
    let result = (|| {
        if length == 0
            || length > MAX_SECRET_BYTES
            || copied != length as isize
            || buffer.len() != length + 1
            || buffer[length] != 0
            || buffer[..length].contains(&0)
        {
            return Err(VaultError::InvalidRequest);
        }
        // Reserve the complete UTF-16-to-UTF-8 worst case before touching secret data; growth must not free unzeroed prefixes.
        let mut decoded = Zeroizing::new(String::with_capacity(length * 3));
        for value in char::decode_utf16(buffer[..length].iter().copied()) {
            decoded.push(value.map_err(|_| VaultError::InvalidRequest)?);
        }
        SecretBytes::new(std::mem::take(&mut *decoded).into_bytes())
    })();
    buffer.zeroize();
    result
}

/// Build a standard dialog from public labels only; every template/item begins on a DWORD boundary.
fn dialog_template(provider: &str, label: &str) -> Vec<u32> {
    let mut words = Vec::<u16>::new();
    dword(
        &mut words,
        WS_POPUP | WS_CAPTION | WS_SYSMENU | (DS_MODALFRAME | DS_CENTER | DS_SETFONT) as u32,
    );
    dword(&mut words, 0);
    words.extend_from_slice(&[7, 0, 0, 360, 134, 0, 0]);
    words.extend(wide("Add provider credential"));
    words.push(9);
    words.extend(wide("Segoe UI"));
    let message = format!("Enter the key for {label} ({provider}). Orchestra stores it securely without displaying it again.");
    item(
        &mut words,
        SS_NOPREFIX,
        0,
        [12, 10, 336, 24],
        1000,
        0x0082,
        &message,
    );
    item(
        &mut words,
        0,
        0,
        [12, 38, 336, 10],
        1001,
        0x0082,
        "API key:",
    );
    item(
        &mut words,
        KEY_STYLE & !WS_CHILD,
        WS_EX_CLIENTEDGE,
        [12, 50, 336, 16],
        KEY_ID as u16,
        0x0081,
        "",
    );
    item(
        &mut words,
        0,
        0,
        [12, 71, 336, 10],
        1003,
        0x0082,
        &format!("Up to {MAX_SECRET_BYTES} UTF-8 bytes. Stored securely on this computer."),
    );
    item(
        &mut words,
        0,
        0,
        [12, 85, 336, 20],
        ERROR_ID as u16,
        0x0082,
        "",
    );
    item(
        &mut words,
        WS_TABSTOP | BS_DEFPUSHBUTTON as u32,
        0,
        [220, 110, 60, 14],
        IDOK as u16,
        0x0080,
        "Save",
    );
    item(
        &mut words,
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        [286, 110, 62, 14],
        IDCANCEL as u16,
        0x0080,
        "Cancel",
    );
    if words.len() % 2 != 0 {
        words.push(0);
    }
    words
        .chunks_exact(2)
        .map(|pair| u32::from(pair[0]) | u32::from(pair[1]) << 16)
        .collect()
}

/// Append one DWORD in the template's UTF-16 storage before its aligned conversion.
fn dword(words: &mut Vec<u16>, value: u32) {
    words.extend_from_slice(&[value as u16, (value >> 16) as u16]);
}

/// Append an aligned standard control with an ordinal class and no creation data.
fn item(
    words: &mut Vec<u16>,
    style: u32,
    extended: u32,
    bounds: [u16; 4],
    id: u16,
    class: u16,
    title: &str,
) {
    if words.len() % 2 != 0 {
        words.push(0);
    }
    dword(words, WS_CHILD | WS_VISIBLE | style);
    dword(words, extended);
    words.extend_from_slice(&bounds);
    words.extend_from_slice(&[id, 0xffff, class]);
    words.extend(wide(title));
    words.push(0);
}

/// Encode public native labels; credential text uses the separate zeroing extraction path.
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::UI::Controls::{
        EM_CANUNDO, EM_GETLIMITTEXT, EM_GETPASSWORDCHAR, EM_REPLACESEL,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateDialogIndirectParamW, DestroyWindow, IsWindowVisible,
    };

    struct HiddenEntry {
        state: Box<DialogState>,
        parent: HWND,
        edit: HWND,
    }

    impl Drop for HiddenEntry {
        /// Release synthetic native storage before its boxed state, including when an assertion fails.
        fn drop(&mut self) {
            clear_edit(self.edit);
            // SAFETY: this fixture owns the modeless hidden dialog; no callback can retain its state after destruction.
            unsafe {
                SetWindowLongPtrW(self.parent, GWLP_USERDATA, 0);
                DestroyWindow(self.parent);
            }
        }
    }

    /// Instantiate the production template without WS_VISIBLE or a modal loop; no test displays a credential prompt.
    fn hidden_entry() -> HiddenEntry {
        let template = dialog_template("Synthetic API", "Synthetic account");
        let mut state = Box::<DialogState>::default();
        // SAFETY: template and state are aligned and live through creation. Windows copies the template during this call.
        unsafe {
            let parent = CreateDialogIndirectParamW(
                GetModuleHandleW(null()),
                template.as_ptr().cast::<DLGTEMPLATE>(),
                null_mut(),
                Some(dialog_proc),
                state.as_mut() as *mut DialogState as LPARAM,
            );
            assert!(
                !parent.is_null(),
                "hidden native production dialog was created"
            );
            let edit = GetDlgItem(parent, KEY_ID);
            let fixture = HiddenEntry {
                state,
                parent,
                edit,
            };
            assert!(
                !fixture.edit.is_null(),
                "production password control has the expected identifier"
            );
            assert!(!GetDlgItem(parent, ERROR_ID).is_null());
            assert!(!GetDlgItem(parent, IDOK).is_null());
            assert!(!GetDlgItem(parent, IDCANCEL).is_null());
            assert_eq!(IsWindowVisible(parent), 0);
            assert_eq!(IsWindowVisible(fixture.edit), 0);
            fixture
        }
    }

    /// Exercise native insertion rather than WM_SETTEXT, which bypasses the control's input limit.
    fn insert(entry: &HiddenEntry, value: &str) {
        clear_edit(entry.edit);
        let text = Zeroizing::new(wide(value));
        // SAFETY: the fixture owns the live EDIT and the UTF-16 input remains alive for the synchronous message.
        unsafe {
            SendMessageW(entry.edit, EM_REPLACESEL, 1, text.as_ptr() as LPARAM);
        }
    }

    #[test]
    /// UI-157/NFR-SEC-001: native masking and exact 580-character entry do not inherit CredUI's short limit.
    fn native_masked_entry_preserves_long_keys_and_overflow_sentinel() {
        let entry = hidden_entry();
        // SAFETY: these read-only messages inspect this fixture's live, hidden EDIT.
        unsafe {
            assert_eq!(
                SendMessageW(entry.edit, EM_GETLIMITTEXT, 0, 0),
                EDIT_LIMIT as isize
            );
            assert_ne!(SendMessageW(entry.edit, EM_GETPASSWORDCHAR, 0, 0), 0);
        }
        for length in [255, 256, 257, 580, MAX_SECRET_BYTES] {
            let value = "x".repeat(length);
            insert(&entry, &value);
            let secret = read_edit(entry.edit).unwrap();
            assert!(
                secret.expose() == value.as_bytes(),
                "every synthetic key byte survives native entry"
            );
        }
        for length in [MAX_SECRET_BYTES + 1, MAX_SECRET_BYTES + 500] {
            insert(&entry, &"x".repeat(length));
            // SAFETY: the fixture owns the EDIT; the count must stop beyond, never at, the accepted byte ceiling.
            let count = unsafe { SendMessageW(entry.edit, WM_GETTEXTLENGTH, 0, 0) };
            assert_eq!(count, EDIT_LIMIT as isize);
            assert_eq!(
                read_edit(entry.edit).unwrap_err(),
                VaultError::InvalidRequest
            );
        }
        let mut saved = hidden_entry();
        let varied: String = (0..580)
            .map(|index| char::from(b'A' + (index % 26) as u8))
            .collect();
        insert(&saved, &varied);
        assert_eq!(
            handle_message(saved.parent, WM_COMMAND, IDOK as WPARAM, 0),
            1
        );
        let secret = saved.state.outcome.take().unwrap().unwrap();
        assert!(
            secret.expose() == varied.as_bytes(),
            "Save returns the entire varied synthetic long key"
        );
        // SAFETY: the fixture retains its hidden modeless dialog and edit until Drop.
        unsafe {
            assert_eq!(SendMessageW(saved.edit, WM_GETTEXTLENGTH, 0, 0), 0);
            assert_eq!(SendMessageW(saved.edit, EM_CANUNDO, 0, 0), 0);
        }
        clear_edit(entry.edit);
        // SAFETY: the fixture's edit still exists, and these read-only checks observe its cleared state.
        unsafe {
            assert_eq!(SendMessageW(entry.edit, WM_GETTEXTLENGTH, 0, 0), 0);
            assert_eq!(SendMessageW(entry.edit, EM_CANUNDO, 0, 0), 0);
        }
    }

    #[test]
    /// NFR-SEC-001: limits count encoded bytes, and invalid or clipped UTF-16 is refused with input buffers zeroed.
    fn exact_decode_checks_utf8_boundaries_terminators_and_zeroing() {
        for value in [
            "x".repeat(580),
            "x".repeat(MAX_SECRET_BYTES),
            "é".repeat(1273) + "x",
            "😀".repeat(636),
        ] {
            let mut buffer = wide(&value);
            let length = buffer.len() - 1;
            let secret = decode_entry(&mut buffer, length, length as isize).unwrap();
            assert!(secret.expose() == value.as_bytes());
            assert!(buffer.iter().all(|unit| *unit == 0));
            assert_eq!(format!("{secret:?}"), "SecretBytes([REDACTED])");
        }
        for (mut buffer, length, copied) in [
            (wide(""), 0, 0),
            (
                wide(&"x".repeat(MAX_SECRET_BYTES + 1)),
                MAX_SECRET_BYTES + 1,
                (MAX_SECRET_BYTES + 1) as isize,
            ),
            (wide(&("é".repeat(1274))), 1274, 1274),
            (wide(&("😀".repeat(637))), 1274, 1274),
            (vec![b'x' as u16, 0, b'y' as u16, 0], 3, 3),
            (vec![0xd800, 0], 1, 1),
            (vec![b'x' as u16, b'y' as u16], 1, 1),
            (wide("ab"), 2, 1),
            (wide("ab"), 2, -1),
        ] {
            assert_eq!(
                decode_entry(&mut buffer, length, copied).unwrap_err(),
                VaultError::InvalidRequest
            );
            assert!(buffer.iter().all(|unit| *unit == 0));
        }
    }

    #[test]
    /// NFR-REL-001/NFR-SEC-001: native cancel/close and invalid Save clear input without replacing saved credentials.
    fn cancelled_or_invalid_long_key_rotation_keeps_vault_state() {
        use super::super::{CredentialVault, MemoryCredentialVault};
        let vault = MemoryCredentialVault::default();
        let original = SecretBytes::new(vec![b'x'; 580]).unwrap();
        let created = vault.create(&original).unwrap();
        for (message, command) in [
            (WM_COMMAND, IDCANCEL as WPARAM),
            (WM_CLOSE, 0),
            (WM_COMMAND, IDOK as WPARAM),
        ] {
            let mut entry = hidden_entry();
            let input_length = if command == IDOK as WPARAM {
                EDIT_LIMIT
            } else {
                580
            };
            insert(&entry, &"y".repeat(input_length));
            assert_eq!(handle_message(entry.parent, message, command, 0), 1);
            if command == IDOK as WPARAM {
                assert!(
                    entry.state.outcome.is_none(),
                    "invalid Save cannot return a truncated credential"
                );
            } else {
                assert_eq!(
                    entry.state.outcome.take().unwrap().unwrap_err(),
                    VaultError::Cancelled
                );
            }
            // SAFETY: the fixture retains its hidden modeless dialog and edit until Drop.
            unsafe {
                assert_eq!(SendMessageW(entry.edit, WM_GETTEXTLENGTH, 0, 0), 0);
                assert_eq!(SendMessageW(entry.edit, EM_CANUNDO, 0, 0), 0);
            }
            assert_eq!(vault.metadata(&created.credential_ref).unwrap(), created);
            let mut observed = Zeroizing::new(Vec::new());
            vault
                .materialize_exact(
                    &created.credential_ref,
                    created.vault_version,
                    &mut |bytes| {
                        observed.extend_from_slice(bytes);
                        Ok(())
                    },
                )
                .unwrap();
            assert!(observed.as_slice() == original.expose());
        }
    }
}
