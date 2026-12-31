//! Sample Windows' existing GPU Engine performance counters in a disposable
//! process. No graphics contexts, process lists or device identifiers leave it.
use std::ffi::OsString;
use std::io::Write;

/// Recognize only the nested supervisor mode so older shells reject it without
/// opening a window. Report a whole busiest-engine percent or null on failure.
pub fn command(arguments: &[OsString]) -> Option<i32> {
    if arguments.first()? != "--supervise-acp-runtime" || arguments.get(1)? != "--gpu-pressure" {
        return None;
    }
    #[cfg(windows)]
    let value = (arguments.len() == 2).then(windows::sample).flatten();
    #[cfg(not(windows))]
    let value: Option<u8> = None;
    let _ = writeln!(
        std::io::stdout().lock(),
        "{}",
        value.map_or_else(|| "null".to_owned(), |n| n.to_string())
    );
    Some(0)
}

#[cfg(any(windows, test))]
fn busiest<'a>(readings: impl Iterator<Item = (&'a str, f64)>) -> Option<u8> {
    // Instances partition an engine by PID. Add the shares of the same
    // adapter/physical GPU/engine, never utilization of independent engines.
    let mut loads = std::collections::HashMap::new();
    for (instance, percent) in readings {
        if let Some((_, engine)) = instance.split_once("_luid_") {
            if percent.is_finite() && percent >= 0.0 {
                *loads.entry(engine).or_insert(0.0) += percent;
            }
        }
    }
    loads.values().map(|n| n.round().min(100.0) as u8).max()
}

#[cfg(windows)]
mod windows {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::System::Performance::*;

    struct Query(PDH_HQUERY);
    impl Drop for Query {
        fn drop(&mut self) {
            // SAFETY: only constructed after open, owns all counters until drop.
            unsafe { PdhCloseQuery(self.0) };
        }
    }

    pub(super) fn sample() -> Option<u8> {
        let mut handle = null_mut();
        // SAFETY: live local query, writable handle and counter, fixed literal
        // path. Two readings are required for this rate counter.
        unsafe {
            if PdhOpenQueryW(null(), 0, &mut handle) != 0 {
                return None;
            }
            let query = Query(handle);
            let mut counter = null_mut();
            let path = windows_sys::w!(r"\GPU Engine(*)\Utilization Percentage");
            if PdhAddEnglishCounterW(query.0, path, 0, &mut counter) != 0
                || PdhCollectQueryData(query.0) != 0
            {
                return None;
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
            if PdhCollectQueryData(query.0) != 0 {
                return None;
            }

            // Use aligned storage for the PDH array and its trailing strings.
            // A changing or oversized instance set is unknown until the next poll.
            let (mut bytes, mut count) = (0, 0);
            if PdhGetFormattedCounterArrayW(
                counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                null_mut(),
            ) != PDH_MORE_DATA
                || bytes == 0
                || bytes > 4 * 1024 * 1024
            {
                return None;
            }
            let mut storage = vec![0u64; (bytes as usize).div_ceil(size_of::<u64>())];
            let items = storage.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            if PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut bytes, &mut count, items)
                != 0
            {
                return None;
            }
            let capacity = size_of_val(storage.as_slice());
            if count as usize > capacity / size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>() {
                return None;
            }
            let names = items.add(count as usize) as usize;
            let end = items as usize + capacity;
            let mut readings = Vec::new();
            for item in std::slice::from_raw_parts(items, count as usize) {
                if !matches!(
                    item.FmtValue.CStatus,
                    PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                ) {
                    continue;
                }
                let address = item.szName as usize;
                if address < names || address >= end || !item.szName.is_aligned() {
                    return None;
                }
                // PDH writes nul-terminated UTF-16 in this same allocation.
                let rest = std::slice::from_raw_parts(item.szName, (end - address) / 2);
                let name =
                    String::from_utf16(&rest[..rest.iter().position(|ch| *ch == 0)?]).ok()?;
                readings.push((name, item.FmtValue.Anonymous.doubleValue));
            }
            super::busiest(readings.iter().map(|(name, n)| (name.as_str(), *n)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simulated_counters_keep_devices_and_engines_distinct() {
        assert_eq!(
            busiest(
                [
                    ("pid_1_luid_A_eng_0", 43.1),
                    ("pid_2_luid_A_eng_0", 48.7),
                    ("pid_1_luid_A_eng_1", 55.0),
                    ("pid_1_luid_B_eng_0", 62.0)
                ]
                .into_iter()
            ),
            Some(92)
        );
        assert_eq!(
            busiest([("pid_1_luid_A_eng_0", f64::NAN), ("other", 80.)].into_iter()),
            None
        );
        assert_eq!(
            command(&["--supervise-acp-runtime".into(), "--other".into()]),
            None
        );
    }
}
