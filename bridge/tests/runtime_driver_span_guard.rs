//! A runtime driver (`block_on`) may poll other tasks on its thread, so it
//! must end any synchronous CPU span around it (`timing::driving_runtime`).
//! Otherwise a frame's paired thread-CPU samples could count other work.
use std::fs;
use std::path::{Path, PathBuf};
use syn::visit::Visit;

fn rust_sources(root: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(root).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_sources(&path, files);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
}

/// Test-only files, and the binaries' entry points: a process entry drives its
/// runtime before any frame or span exists, and cannot reach the crate-private
/// marker.
fn exempt(path: &Path) -> bool {
    path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy();
        name == "tests" || name == "tests.rs" || name.ends_with("_tests.rs") || name == "bin"
    }) || path == Path::new("main.rs")
}

fn test_gated(attrs: &[syn::Attribute]) -> bool {
    attrs.iter().any(|attr| {
        attr.path().is_ident("cfg")
            && attr
                .parse_args::<syn::Meta>()
                .is_ok_and(|meta| test_only(&meta))
    })
}

/// `test`, or an `all(..)` that requires it.
fn test_only(predicate: &syn::Meta) -> bool {
    match predicate {
        syn::Meta::Path(path) => path.is_ident("test"),
        syn::Meta::List(list) if list.path.is_ident("all") => list
            .parse_args_with(
                syn::punctuated::Punctuated::<syn::Meta, syn::Token![,]>::parse_terminated,
            )
            .is_ok_and(|all| all.iter().any(test_only)),
        _ => false,
    }
}

#[derive(Default)]
struct Drivers {
    inside_marker: usize,
    unmarked: usize,
}

impl<'ast> Visit<'ast> for Drivers {
    fn visit_item_mod(&mut self, item: &'ast syn::ItemMod) {
        if !test_gated(&item.attrs) {
            syn::visit::visit_item_mod(self, item);
        }
    }

    fn visit_item_use(&mut self, item: &'ast syn::ItemUse) {
        if !test_gated(&item.attrs) {
            syn::visit::visit_item_use(self, item);
        }
    }

    // An imported executor (`use futures::executor::block_on`) is a driver
    // its bare calls would hide.
    fn visit_use_name(&mut self, name: &'ast syn::UseName) {
        if name.ident == "block_on" {
            self.unmarked += 1;
        }
    }

    fn visit_use_rename(&mut self, rename: &'ast syn::UseRename) {
        if rename.ident == "block_on" {
            self.unmarked += 1;
        }
    }

    fn visit_item_fn(&mut self, item: &'ast syn::ItemFn) {
        if !test_gated(&item.attrs) {
            syn::visit::visit_item_fn(self, item);
        }
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        if !test_gated(&item.attrs) {
            syn::visit::visit_impl_item_fn(self, item);
        }
    }

    fn visit_stmt(&mut self, stmt: &'ast syn::Stmt) {
        let attrs = match stmt {
            syn::Stmt::Local(local) => &local.attrs[..],
            syn::Stmt::Expr(syn::Expr::Block(block), _) => &block.attrs[..],
            _ => &[],
        };
        if !test_gated(attrs) {
            syn::visit::visit_stmt(self, stmt);
        }
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        let path = match &*call.func {
            syn::Expr::Path(path) => Some(&path.path),
            _ => None,
        };
        let last = |name: &str| {
            path.and_then(|path| path.segments.last())
                .is_some_and(|last| last.ident == name)
        };
        // A qualified call (`Handle::block_on(&handle, work)`) drives too. A
        // bare `block_on(work)` is a local helper, whose own body is checked,
        // or an import, which `visit_use_name` counts.
        let qualified = path.is_some_and(|path| path.segments.len() > 1);
        if qualified && last("block_on") && self.inside_marker == 0 {
            self.unmarked += 1;
        }
        if last("driving_runtime") {
            self.inside_marker += 1;
            syn::visit::visit_expr_call(self, call);
            self.inside_marker -= 1;
        } else {
            syn::visit::visit_expr_call(self, call);
        }
    }

    fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
        if call.method == "block_on" && self.inside_marker == 0 {
            self.unmarked += 1;
        }
        syn::visit::visit_expr_method_call(self, call);
    }

    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        // Macro bodies are not parsed. A driver hidden in one is still found.
        if self.inside_marker == 0 && mac.tokens.to_string().contains("block_on") {
            self.unmarked += 1;
        }
    }
}

fn unmarked_drivers(source: &str) -> usize {
    let file = syn::parse_file(source).unwrap();
    let mut drivers = Drivers::default();
    drivers.visit_file(&file);
    drivers.unmarked
}

#[test]
fn every_production_runtime_driver_ends_the_cpu_span() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    rust_sources(&root, &mut files);
    let mut violations = Vec::new();
    for path in files {
        let relative = path.strip_prefix(&root).unwrap();
        if exempt(relative) {
            continue;
        }
        let count = unmarked_drivers(&fs::read_to_string(&path).unwrap());
        if count != 0 {
            violations.push(format!("{}: {count}", relative.display()));
        }
    }
    violations.sort();
    assert!(
        violations.is_empty(),
        "wrap each block_on in crate::timing::driving_runtime: {violations:?}"
    );
}

#[test]
fn the_guard_finds_unmarked_drivers_and_skips_test_code() {
    assert_eq!(unmarked_drivers("fn f() { runtime.block_on(work); }"), 1);
    assert_eq!(
        unmarked_drivers("fn f() { crate::timing::driving_runtime(|| runtime.block_on(work)); }"),
        0
    );
    assert_eq!(
        unmarked_drivers("fn f() { driving_runtime(|| { let x = 1; handle.block_on(work(x)) }); }"),
        0
    );
    assert_eq!(
        unmarked_drivers("fn f() { select!(handle.block_on(work)); }"),
        1
    );
    assert_eq!(
        unmarked_drivers("fn f() { tokio::runtime::Handle::block_on(&handle, work); }"),
        1
    );
    assert_eq!(
        unmarked_drivers("fn f() { Runtime::block_on(&runtime, work); }"),
        1
    );
    assert_eq!(
        unmarked_drivers(
            "fn f() { driving_runtime(|| tokio::runtime::Handle::block_on(&handle, work)); }"
        ),
        0
    );
    assert_eq!(
        unmarked_drivers("use futures::executor::block_on; fn f() { block_on(work); }"),
        1
    );
    assert_eq!(
        unmarked_drivers("use futures::executor::block_on as drive; fn f() { drive(work); }"),
        1
    );
    assert_eq!(
        unmarked_drivers("#[cfg(test)] use futures::executor::block_on;"),
        0
    );
    assert_eq!(
        unmarked_drivers(
            "fn block_on(w: W) { driving_runtime(|| r.block_on(w)) } fn g() { block_on(x); }"
        ),
        0
    );
    assert_eq!(
        unmarked_drivers("#[cfg(test)] mod tests { fn f() { runtime.block_on(work); } }"),
        0
    );
    assert_eq!(
        unmarked_drivers("#[cfg(test)] fn f() { runtime.block_on(work); }"),
        0
    );
    assert_eq!(
        unmarked_drivers("fn f() { #[cfg(test)] let x = runtime.block_on(work); }"),
        0
    );
    assert_eq!(
        unmarked_drivers("#[cfg(all(test, unix))] mod t { fn f() { r.block_on(w); } }"),
        0
    );
    for production in ["not(test)", "any(test, unix)", "unix"] {
        let source = format!("#[cfg({production})] fn f() {{ r.block_on(w); }}");
        assert_eq!(unmarked_drivers(&source), 1, "{source}");
    }
}
