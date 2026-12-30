//! netproxy core logic, compiled to `wasm32-unknown-unknown` and loaded by the
//! Chrome extension's service worker and popup.
//!
//! Exports raw C ABI functions that exchange JSON/strings through WASM memory.
//! The JS side (`extension/wasm-bridge.js`) owns browser APIs (fetch, chrome.*),
//! while all rule matching, probe classification and PAC generation live here.

use serde::{Deserialize, Serialize};
use std::alloc::{alloc as raw_alloc, dealloc as raw_dealloc, Layout};
use std::ffi::CString;
use std::os::raw::c_char;

mod mihomo_api;
mod mihomo_nodes;
mod mihomo_rules;
mod pac;
mod probe;
mod rules;
mod upstream;

#[cfg(test)]
pub(crate) use mihomo_api::*;
#[cfg(test)]
pub(crate) use mihomo_nodes::*;
#[cfg(test)]
pub(crate) use mihomo_rules::*;
#[cfg(test)]
pub(crate) use pac::*;
#[cfg(test)]
pub(crate) use probe::*;
pub(crate) use rules::*;
pub(crate) use upstream::*;

// ---------------------------------------------------------------------------
// Memory helpers for JS <-> WASM string passing
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let size = len.max(1);
    let layout = Layout::from_size_align(size, 1).expect("valid layout");
    unsafe { raw_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let size = len.max(1);
    if let Ok(layout) = Layout::from_size_align(size, 1) {
        unsafe { raw_dealloc(ptr, layout) };
    }
}

fn to_c_string(mut s: String) -> *mut c_char {
    // C strings cannot contain NUL; JSON/PAC output never legitimately does.
    s.retain(|c| c != '\0');
    match CString::new(s) {
        Ok(c) => c.into_raw(),
        Err(_) => CString::new("").unwrap().into_raw(),
    }
}

#[no_mangle]
pub extern "C" fn free_cstr(ptr: *mut c_char) {
    if !ptr.is_null() {
        unsafe {
            drop(CString::from_raw(ptr));
        }
    }
}

unsafe fn read_input(ptr: *const u8, len: usize) -> Result<String, String> {
    if ptr.is_null() && len > 0 {
        return Err("null input pointer".into());
    }
    if len == 0 {
        return Ok(String::new());
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    String::from_utf8(slice.to_vec()).map_err(|e| format!("input is not UTF-8: {e}"))
}

#[no_mangle]
pub extern "C" fn core_version() -> *mut c_char {
    to_c_string(format!("netproxy {} (wasm)", env!("CARGO_PKG_VERSION")))
}

// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests;
