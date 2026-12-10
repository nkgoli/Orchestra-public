//! FR-GIT-006: fixed GitHub HTTPS metadata probe; no redirects, URLs or secrets returned.
use serde_json::Value;

#[cfg(not(windows))]

pub fn read_repository(_owner: &str, _name: &str, _secret: &str) -> Result<Value, &'static str> {
    Err("GITHUB_CAPABILITY_UNAVAILABLE")
}

#[cfg(windows)]
pub fn read_repository(owner: &str, name: &str, secret: &str) -> Result<Value, &'static str> {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders,
        WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption,
        WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE,
        WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_NEVER,
        WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    };
    use zeroize::Zeroize;
    struct Handle(*mut c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: this handle is exclusively owned and closed exactly once.
                unsafe { WinHttpCloseHandle(self.0) };
            }
        }
    }
    let wide = |value: &str| {
        value
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>()
    };
    let user_agent = wide("Orchestra-GitHub/1");
    let host = wide("api.github.com");
    let path = wide(&format!("/repos/{owner}/{name}"));
    let method = wide("GET");
    let mut header_text = format!("Authorization: Bearer {secret}\r\nAccept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n");
    let mut headers = wide(&header_text);
    header_text.zeroize();
    // WinHTTP read timeouts apply per read. A total deadline also bounds a
    // slow-drip response; one in-progress read may use its ten-second timeout.
    let deadline = Instant::now() + Duration::from_secs(25);
    // SAFETY: UTF-16 buffers remain alive for each synchronous call; optional pointers are null.
    let session = Handle(unsafe {
        WinHttpOpen(
            user_agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null(),
            null(),
            0,
        )
    });
    if session.0.is_null() {
        headers.zeroize();
        return Err("GITHUB_CAPABILITY_UNAVAILABLE");
    }
    // SAFETY: every following handle is checked before use and owned by its RAII wrapper.
    let outcome = unsafe {
        (|| {
            if WinHttpSetTimeouts(session.0, 5_000, 5_000, 10_000, 10_000) == 0 {
                return Err("GITHUB_CAPABILITY_UNAVAILABLE");
            }
            let connection = Handle(WinHttpConnect(session.0, host.as_ptr(), 443, 0));
            if connection.0.is_null() {
                return Err("GITHUB_CAPABILITY_UNAVAILABLE");
            }
            let request = Handle(WinHttpOpenRequest(
                connection.0,
                method.as_ptr(),
                path.as_ptr(),
                null(),
                null(),
                null(),
                WINHTTP_FLAG_SECURE,
            ));
            if request.0.is_null() {
                return Err("GITHUB_CAPABILITY_UNAVAILABLE");
            }
            let redirect_policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            if WinHttpSetOption(
                request.0,
                WINHTTP_OPTION_REDIRECT_POLICY,
                (&redirect_policy as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            ) == 0
            {
                return Err("GITHUB_CAPABILITY_UNAVAILABLE");
            }
            if WinHttpSendRequest(
                request.0,
                headers.as_ptr(),
                (headers.len() - 1) as u32,
                null(),
                0,
                0,
                0,
            ) == 0
                || WinHttpReceiveResponse(request.0, null_mut()) == 0
            {
                return Err("GITHUB_CAPABILITY_UNAVAILABLE");
            }
            let mut status = 0_u32;
            let mut size = std::mem::size_of::<u32>() as u32;
            let mut index = 0_u32;
            if WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(),
                (&mut status as *mut u32).cast(),
                &mut size,
                &mut index,
            ) == 0
            {
                return Err("GITHUB_CAPABILITY_UNAVAILABLE");
            }
            match status {
                200 => (),
                401 => return Err("GITHUB_CREDENTIAL_REJECTED"),
                403 => return Err("GITHUB_PERMISSION_DENIED"),
                404 => return Err("GITHUB_REPOSITORY_UNAVAILABLE"),
                429 => return Err("GITHUB_RATE_LIMITED"),
                _ => return Err("GITHUB_CAPABILITY_UNAVAILABLE"),
            }
            let mut bytes = Vec::new();
            let mut buffer = [0_u8; 8 * 1024];
            loop {
                if Instant::now() >= deadline {
                    bytes.zeroize();
                    return Err("GITHUB_CAPABILITY_UNAVAILABLE");
                }
                let mut read = 0_u32;
                if WinHttpReadData(
                    request.0,
                    buffer.as_mut_ptr().cast(),
                    buffer.len() as u32,
                    &mut read,
                ) == 0
                {
                    bytes.zeroize();
                    return Err("GITHUB_CAPABILITY_UNAVAILABLE");
                }
                if read == 0 {
                    break;
                }
                if bytes.len() + read as usize > 256 * 1024 {
                    bytes.zeroize();
                    return Err("GITHUB_UPSTREAM_RESPONSE_INVALID");
                }
                bytes.extend_from_slice(&buffer[..read as usize]);
            }
            let value =
                serde_json::from_slice(&bytes).map_err(|_| "GITHUB_UPSTREAM_RESPONSE_INVALID");
            bytes.zeroize();
            value
        })()
    };
    headers.zeroize();
    outcome
}
