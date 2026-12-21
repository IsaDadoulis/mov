/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

//! Mov Shield: element hiding ("cosmetic filtering") on top of the
//! adblock-rust engine that Gecko already vendors for the content
//! classifier. Network blocking stays with the content classifier; this
//! engine only answers "which elements should be hidden on this page".
//!
//! Threading: an engine is built on a background thread and then handed to
//! the main thread, which is its only user from then on (see
//! MovShieldService.cpp). The `single-thread` adblock feature is fine for
//! that hand-off because the build thread keeps no references.

use std::collections::HashSet;

use adblock::lists::{FilterSet, ParseOptions, RuleTypes};
use adblock::Engine;
use nserror::{nsresult, NS_ERROR_FAILURE, NS_ERROR_INVALID_ARG, NS_OK};
use nsstring::{nsACString, nsCString};
use thin_vec::ThinVec;

pub struct MovShieldEngine {
    engine: Engine,
}

// Network exceptions that switch hiding off for a site ("@@||site^$generichide").
// They are the only network rules the hiding engine needs; network blocking
// itself is done by the content classifier.
const HIDE_EXCEPTION_OPTIONS: [&str; 6] =
    ["generichide", "ghide", "elemhide", "ehide", "specifichide", "shide"];

fn is_hide_exception(line: &str) -> bool {
    line.starts_with("@@")
        && line.rfind('$').map_or(false, |i| {
            line[i + 1..]
                .split(',')
                .any(|option| HIDE_EXCEPTION_OPTIONS.contains(&option.trim()))
        })
}

/// Build an engine from the text of one or more filter lists (one rule per
/// line). Only hiding rules and hiding exceptions are kept: with Mov's lists
/// that is about 30 MB instead of about 90 MB for every rule.
#[no_mangle]
pub unsafe extern "C" fn mov_shield_engine_from_list(
    list: &nsACString,
    out_engine: *mut *mut MovShieldEngine,
) -> nsresult {
    if out_engine.is_null() {
        return NS_ERROR_INVALID_ARG;
    }
    let text = String::from_utf8_lossy(list.as_ref());
    let rules: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('!') && !line.starts_with('['))
        .collect();

    let mut set = FilterSet::new(false);
    set.add_filters(
        rules.iter(),
        ParseOptions {
            rule_types: RuleTypes::CosmeticOnly,
            ..ParseOptions::default()
        },
    );
    set.add_filters(
        rules.iter().filter(|line| is_hide_exception(line)),
        ParseOptions {
            rule_types: RuleTypes::NetworkOnly,
            ..ParseOptions::default()
        },
    );
    let engine = Engine::from_filter_set(set, true);
    *out_engine = Box::into_raw(Box::new(MovShieldEngine { engine }));
    NS_OK
}

#[no_mangle]
pub unsafe extern "C" fn mov_shield_engine_destroy(engine: *mut MovShieldEngine) {
    if !engine.is_null() {
        drop(Box::from_raw(engine));
    }
}

/// Site-specific hiding rules for `url`, as JSON:
/// {"hide_selectors":[...],"procedural_actions":[...],"exceptions":[...],
///  "injected_script":"","generichide":false}
#[no_mangle]
pub unsafe extern "C" fn mov_shield_engine_url_cosmetic_resources(
    engine: *const MovShieldEngine,
    url: &nsACString,
    out_json: &mut nsACString,
) -> nsresult {
    if engine.is_null() {
        return NS_ERROR_INVALID_ARG;
    }
    let url = String::from_utf8_lossy(url.as_ref());
    let resources = (*engine).engine.url_cosmetic_resources(&url);
    match serde_json::to_string(&resources) {
        Ok(json) => {
            out_json.assign(&json);
            NS_OK
        }
        Err(_) => NS_ERROR_FAILURE,
    }
}

/// Generic hiding rules that match the given classes and ids seen on a page,
/// minus the page's exceptions (from the url_cosmetic_resources result).
#[no_mangle]
pub unsafe extern "C" fn mov_shield_engine_hidden_class_id_selectors(
    engine: *const MovShieldEngine,
    classes: &ThinVec<nsCString>,
    ids: &ThinVec<nsCString>,
    exceptions: &ThinVec<nsCString>,
    out_selectors: &mut ThinVec<nsCString>,
) -> nsresult {
    if engine.is_null() {
        return NS_ERROR_INVALID_ARG;
    }
    fn strings(list: &ThinVec<nsCString>) -> Vec<String> {
        list.iter()
            .map(|s| String::from_utf8_lossy(s.as_ref()).into_owned())
            .collect()
    }
    let exceptions: HashSet<String> = strings(exceptions).into_iter().collect();
    let selectors =
        (*engine)
            .engine
            .hidden_class_id_selectors(strings(classes), strings(ids), &exceptions);

    out_selectors.clear();
    for selector in selectors {
        let mut s = nsCString::new();
        s.assign(&selector);
        out_selectors.push(s);
    }
    NS_OK
}
