//! ADR-329: whether the app runs as an installed MSIX package, and its package app identity.

/// The package's app user model ID (`<package family name>!App`) when Orchestra runs from an
/// MSIX install; `None` for an unpackaged build. Notifications must use it when packaged.
#[cfg(windows)]
pub fn app_user_model_id() -> Option<String> {
    use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use windows_sys::Win32::Storage::Packaging::Appx::GetCurrentApplicationUserModelId;

    /// APPLICATION_USER_MODEL_ID_MAX_LENGTH, including the terminator.
    const MAX_LENGTH: u32 = 130;
    let mut length = 0_u32;
    // SAFETY: a null buffer with zero length only asks for the required length.
    let status = unsafe { GetCurrentApplicationUserModelId(&mut length, std::ptr::null_mut()) };
    if status != ERROR_INSUFFICIENT_BUFFER || length == 0 || length > MAX_LENGTH {
        return None;
    }
    let mut buffer = vec![0_u16; length as usize];
    // SAFETY: the buffer holds exactly `length` UTF-16 units, as the first call required.
    let status = unsafe { GetCurrentApplicationUserModelId(&mut length, buffer.as_mut_ptr()) };
    if status != 0 {
        return None;
    }
    let end = buffer
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(buffer.len());
    String::from_utf16(&buffer[..end])
        .ok()
        .filter(|id| !id.is_empty())
}

/// Unpackaged everywhere but Windows.
#[cfg(not(windows))]
pub fn app_user_model_id() -> Option<String> {
    None
}
