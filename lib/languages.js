// Language catalogue: which languages this machine can build in, and what each is missing.
//
// Split out of index.js: this section answers one question about this machine and reaches into nothing
// else - no Library, no tool wiring - so every other part may depend on it without going through the
// tool layer. The catalogue itself says what it knows and what it merely assumes.

import fs from "node:fs";
import path from "node:path";

// library_detect answers "is this one tool here". This answers a different question - "which languages are
// usable at all, and which piece of each is missing" - because the decision it feeds is "what do I write
// this in", and that decision needs to know whether a language works end to end rather than whether one
// binary happens to sit on PATH.
//
// The rule carries over unchanged: nothing here is executed. A name is looked up on PATH and its existence
// is checked; no --version is run and no build is started. A version is only reported when the file name or
// the path already carries one (python3.12, jdk-21), which is a fact on disk rather than something a program
// answered. Running a candidate to ask its version would turn a static read into an execution, and the first
// tool to do that teaches the next one to.
//
// `essential` marks the roles a language needs to be usable rather than merely present: a compiler for C, an
// interpreter for Python, build-or-package where the language has one. A language with only a language server
// on PATH is installed far enough to confuse a search and not far enough to build with - that difference is
// the whole point of grouping by language instead of listing binaries.
export const LANGUAGE_CATALOG = [
  { id: "c", name: "C", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["gcc", "clang", "cc", "tcc"] },
    { role: "build", essential: true, names: ["make", "cmake", "ninja", "meson"] },
    { role: "debug", names: ["gdb", "lldb"] },
    { role: "linter", names: ["cppcheck", "clang-tidy"] },
  ] },
  { id: "cpp", name: "C++", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["g++", "clang++", "c++"] },
    { role: "build", essential: true, names: ["make", "cmake", "ninja", "meson"] },
    { role: "debug", names: ["gdb", "lldb"] },
    { role: "linter", names: ["clang-tidy", "cppcheck"] },
  ] },
  { id: "assembly", name: "Assembly", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["nasm", "yasm", "as", "gas"] },
    { role: "linker", names: ["ld", "link"] },
    { role: "inspector", names: ["objdump", "ndisasm"] },
  ] },
  { id: "rust", name: "Rust", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["rustc"] },
    { role: "build", essential: true, names: ["cargo"] },
    { role: "formatter", names: ["rustfmt"] },
    { role: "linter", names: ["clippy-driver", "cargo-clippy"] },
    { role: "lsp", names: ["rust-analyzer"] },
  ] },
  { id: "go", name: "Go", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["go"] },
    { role: "build", essential: true, names: ["go"] },
    { role: "formatter", names: ["gofmt", "goimports"] },
    { role: "lsp", names: ["gopls"] },
    { role: "debug", names: ["dlv"] },
  ] },
  { id: "zig", name: "Zig", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["zig"] },
    { role: "lsp", names: ["zls"] },
  ] },
  { id: "nim", name: "Nim", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["nim"] },
    { role: "package", names: ["nimble"] },
  ] },
  { id: "d", name: "D", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["dmd", "ldc2", "gdc"] },
    { role: "package", names: ["dub"] },
  ] },
  { id: "swift", name: "Swift", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["swiftc", "swift"] },
    { role: "build", essential: true, names: ["swift"] },
    { role: "lsp", names: ["sourcekit-lsp"] },
  ] },
  { id: "crystal", name: "Crystal", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["crystal"] },
    { role: "package", names: ["shards"] },
  ] },
  { id: "v", name: "V", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["v"] },
  ] },
  { id: "fortran", name: "Fortran", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["gfortran", "flang", "ifort", "ifx"] },
    { role: "build", names: ["make", "cmake"] },
  ] },
  { id: "ada", name: "Ada", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["gnat", "gnatmake", "gprbuild"] },
  ] },
  { id: "cobol", name: "COBOL", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["cobc", "cobcrun"] },
  ] },
  { id: "pascal", name: "Pascal", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["fpc", "ppcx64"] },
  ] },
  { id: "haskell", name: "Haskell", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["ghc", "ghci", "runghc"] },
    { role: "build", essential: true, names: ["cabal", "stack"] },
    { role: "package", names: ["cabal", "stack"] },
  ] },
  { id: "ocaml", name: "OCaml", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["ocamlc", "ocamlopt", "ocaml"] },
    { role: "build", essential: true, names: ["dune"] },
    { role: "package", names: ["opam"] },
  ] },
  { id: "java", name: "Java", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["javac"] },
    { role: "runtime", essential: true, names: ["java"] },
    { role: "build", essential: true, names: ["mvn", "gradle", "ant"] },
    { role: "repl", names: ["jshell"] },
    { role: "debug", names: ["jdb"] },
  ] },
  { id: "kotlin", name: "Kotlin", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["kotlinc"] },
    { role: "runtime", names: ["kotlin"] },
    { role: "build", essential: true, names: ["gradle", "mvn"] },
  ] },
  { id: "scala", name: "Scala", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["scalac", "scala-cli"] },
    { role: "build", essential: true, names: ["sbt", "scala-cli", "gradle"] },
    { role: "repl", names: ["scala"] },
  ] },
  { id: "groovy", name: "Groovy", kind: "vm", tools: [
    { role: "runtime", essential: true, names: ["groovy"] },
    { role: "build", essential: true, names: ["gradle"] },
  ] },
  { id: "clojure", name: "Clojure", kind: "vm", tools: [
    { role: "runtime", essential: true, names: ["clojure", "clj"] },
    { role: "build", essential: true, names: ["lein", "clojure", "deps.clj"] },
  ] },
  { id: "csharp", name: "C#", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["csc", "dotnet"] },
    { role: "runtime", names: ["dotnet"] },
    { role: "build", essential: true, names: ["msbuild", "dotnet"] },
    { role: "package", names: ["nuget", "dotnet"] },
  ] },
  { id: "fsharp", name: "F#", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["fsc", "dotnet"] },
    { role: "build", essential: true, names: ["dotnet"] },
  ] },
  { id: "vbnet", name: "VB.NET", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["vbc", "dotnet"] },
    { role: "build", essential: true, names: ["dotnet", "msbuild"] },
  ] },
  { id: "erlang", name: "Erlang", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["erlc"] },
    { role: "runtime", essential: true, names: ["erl", "escript"] },
    { role: "build", names: ["rebar3"] },
  ] },
  { id: "elixir", name: "Elixir", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["elixirc", "elixir"] },
    { role: "runtime", essential: true, names: ["elixir", "iex"] },
    { role: "build", essential: true, names: ["mix"] },
  ] },
  { id: "dart", name: "Dart", kind: "vm", tools: [
    { role: "compiler", essential: true, names: ["dart"] },
    { role: "runtime", names: ["dart"] },
    { role: "build", essential: true, names: ["pub", "dart", "flutter"] },
  ] },
  { id: "python", name: "Python", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["python3", "python", "py", "pypy3"] },
    { role: "package", essential: true, names: ["pip3", "pip", "uv", "poetry", "conda"] },
    { role: "repl", names: ["ipython", "python3", "python"] },
    { role: "linter", names: ["ruff", "flake8", "pylint", "mypy", "pyright"] },
    { role: "formatter", names: ["black", "ruff", "autopep8"] },
    { role: "test", names: ["pytest"] },
  ] },
  { id: "ruby", name: "Ruby", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["ruby"] },
    { role: "package", essential: true, names: ["gem", "bundle", "bundler"] },
    { role: "repl", names: ["irb"] },
    { role: "linter", names: ["rubocop"] },
  ] },
  { id: "perl", name: "Perl", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["perl"] },
    { role: "package", essential: true, names: ["cpan", "cpanm"] },
    { role: "test", names: ["prove"] },
  ] },
  { id: "php", name: "PHP", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["php"] },
    { role: "package", essential: true, names: ["composer"] },
    { role: "test", names: ["phpunit"] },
  ] },
  { id: "lua", name: "Lua", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["lua", "lua5.4", "luajit"] },
    { role: "package", names: ["luarocks"] },
  ] },
  { id: "r", name: "R", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["Rscript", "R"] },
    { role: "package", names: ["R"] },
    { role: "repl", names: ["R"] },
  ] },
  { id: "julia", name: "Julia", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["julia"] },
    { role: "package", names: ["julia"] },
  ] },
  { id: "octave", name: "Octave", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["octave", "octave-cli"] },
  ] },
  { id: "prolog", name: "Prolog", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["swipl", "prolog"] },
  ] },
  { id: "racket", name: "Racket", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["racket"] },
    { role: "package", names: ["raco"] },
  ] },
  { id: "scheme", name: "Scheme", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["guile", "chez", "csi"] },
  ] },
  { id: "lisp", name: "Common Lisp", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["sbcl", "clisp", "ecl"] },
    { role: "package", names: ["quicklisp", "asdf"] },
  ] },
  { id: "tcl", name: "Tcl", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["tclsh", "wish"] },
  ] },
  { id: "awk", name: "AWK", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["awk", "gawk", "nawk", "mawk"] },
  ] },
  { id: "bash", name: "Shell (POSIX/bash)", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["bash", "sh", "zsh", "fish", "dash", "busybox"] },
    { role: "linter", names: ["shellcheck"] },
    { role: "formatter", names: ["shfmt"] },
  ] },
  { id: "powershell", name: "PowerShell", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["pwsh", "powershell"] },
    { role: "linter", names: ["invoke-scriptanalyzer"] },
  ] },
  { id: "batch", name: "Windows batch", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["cmd"] },
  ] },
  { id: "javascript", name: "JavaScript", kind: "interpreted", tools: [
    { role: "runtime", essential: true, names: ["node", "bun", "deno"] },
    { role: "package", essential: true, names: ["npm", "yarn", "pnpm", "bun"] },
    { role: "linter", names: ["eslint"] },
    { role: "formatter", names: ["prettier"] },
    { role: "test", names: ["vitest", "jest", "mocha"] },
  ] },
  { id: "typescript", name: "TypeScript", kind: "transpiled", tools: [
    { role: "compiler", essential: true, names: ["tsc"] },
    { role: "runtime", essential: true, names: ["node", "bun", "deno", "ts-node", "tsx"] },
    { role: "linter", names: ["eslint"] },
    { role: "formatter", names: ["prettier"] },
  ] },
  { id: "deno", name: "Deno", kind: "interpreted", tools: [
    { role: "runtime", essential: true, names: ["deno"] },
    { role: "formatter", names: ["deno", "dprint"] },
  ] },
  { id: "bun", name: "Bun", kind: "interpreted", tools: [
    { role: "runtime", essential: true, names: ["bun"] },
  ] },
  { id: "webassembly", name: "WebAssembly", kind: "bytecode", tools: [
    { role: "compiler", essential: true, names: ["wat2wasm", "wasm-pack", "emcc", "clang"] },
    { role: "runtime", essential: true, names: ["wasmtime", "wasmer", "node", "wasm3"] },
    { role: "optimizer", names: ["wasm-opt"] },
  ] },
  { id: "verilog", name: "Verilog/SystemVerilog", kind: "hdl", tools: [
    { role: "compiler", essential: true, names: ["iverilog", "verilator"] },
    { role: "synthesizer", names: ["yosys"] },
    { role: "test", names: ["vvp"] },
  ] },
  { id: "vhdl", name: "VHDL", kind: "hdl", tools: [
    { role: "compiler", essential: true, names: ["ghdl", "nvc"] },
  ] },
  { id: "cuda", name: "CUDA", kind: "gpu", tools: [
    { role: "compiler", essential: true, names: ["nvcc"] },
    { role: "inspector", names: ["nvdisasm", "cuobjdump"] },
  ] },
  { id: "hmoca", name: "HMYR (hmoca)", kind: "bytecode", tools: [
    { role: "runtime", essential: true, names: ["hmyr"] },
    { role: "interpreter", names: ["hmyr"] },
  ] },
  { id: "objective-c", name: "Objective-C", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["clang"] },
    { role: "build", essential: true, names: ["make", "cmake", "xcodebuild"] },
  ] },
  { id: "smalltalk", name: "Smalltalk", kind: "vm", tools: [
    { role: "runtime", essential: true, names: ["pharo", "squeak", "gnu-smalltalk", "gst"] },
  ] },
  { id: "forth", name: "Forth", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["gforth", "forth", "pforth"] },
  ] },
  { id: "apl", name: "APL", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["dyalog", "apl", "gnu-apl"] },
  ] },
  { id: "matlab", name: "MATLAB", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["matlab"] },
    { role: "build", names: ["mcc"] },
  ] },
  { id: "wolfram", name: "Wolfram Language", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["wolframscript", "wolfram", "math"] },
  ] },
  { id: "scilab", name: "Scilab", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["scilab-cli", "scilab"] },
  ] },
  { id: "sql", name: "SQL", kind: "query", tools: [
    { role: "runtime", essential: true, names: ["sqlite3", "psql", "mysql", "mariadb", "duckdb"] },
  ] },
  { id: "plsql", name: "PL/SQL", kind: "query", tools: [
    { role: "runtime", essential: true, names: ["sqlplus", "sqlcl"] },
  ] },
  { id: "tsql", name: "T-SQL", kind: "query", tools: [
    { role: "runtime", essential: true, names: ["sqlcmd", "bcp"] },
  ] },
  { id: "basic", name: "BASIC", kind: "interpreted", tools: [
    { role: "compiler", essential: true, names: ["fbc", "qb64", "gambas"] },
    { role: "interpreter", names: ["bas", "bwbasic"] },
  ] },
  { id: "vbscript", name: "VBScript", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["cscript", "wscript"] },
  ] },
  { id: "autohotkey", name: "AutoHotkey", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["autohotkey", "autohotkeyu64", "ahk"] },
  ] },
  { id: "autoit", name: "AutoIt", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["autoit3", "aut2exe"] },
  ] },
  { id: "rexx", name: "Rexx", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["rexx", "regina", "ooRexx"] },
  ] },
  { id: "modula2", name: "Modula-2", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["gm2", "gm2-cc1"] },
  ] },
  { id: "vala", name: "Vala", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["valac"] },
    { role: "build", essential: true, names: ["meson", "make"] },
    { role: "package", names: ["pkg-config"] },
  ] },
  { id: "odin", name: "Odin", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["odin"] },
    { role: "lsp", names: ["ols"] },
  ] },
  { id: "elm", name: "Elm", kind: "transpiled", tools: [
    { role: "compiler", essential: true, names: ["elm"] },
    { role: "package", essential: true, names: ["elm"] },
    { role: "test", names: ["elm-test"] },
  ] },
  { id: "purescript", name: "PureScript", kind: "transpiled", tools: [
    { role: "compiler", essential: true, names: ["purs"] },
    { role: "package", essential: true, names: ["spago", "psc-package"] },
  ] },
  { id: "rescript", name: "ReScript", kind: "transpiled", tools: [
    { role: "compiler", essential: true, names: ["rescript", "bsc"] },
    { role: "package", essential: true, names: ["npm", "yarn", "pnpm"] },
  ] },
  { id: "gleam", name: "Gleam", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["gleam"] },
    { role: "package", essential: true, names: ["gleam"] },
  ] },
  { id: "haxe", name: "Haxe", kind: "transpiled", tools: [
    { role: "compiler", essential: true, names: ["haxe"] },
    { role: "package", essential: true, names: ["haxelib"] },
  ] },
  { id: "hack", name: "Hack", kind: "transpiled", tools: [
    { role: "compiler", essential: true, names: ["hhvm", "hh_client"] },
    { role: "package", names: ["composer"] },
  ] },
  { id: "raku", name: "Raku", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["raku", "rakudo", "perl6"] },
    { role: "package", names: ["zef"] },
  ] },
  { id: "nushell", name: "Nushell", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["nu"] },
  ] },
  { id: "xonsh", name: "Xonsh", kind: "scripting", tools: [
    { role: "interpreter", essential: true, names: ["xonsh"] },
  ] },
  { id: "solidity", name: "Solidity", kind: "bytecode", tools: [
    { role: "compiler", essential: true, names: ["solc", "solcjs", "forge"] },
    { role: "package", names: ["npm", "yarn", "pnpm"] },
    { role: "test", names: ["forge", "hardhat"] },
  ] },
  { id: "cairo", name: "Cairo", kind: "bytecode", tools: [
    { role: "compiler", essential: true, names: ["scarb", "cairo-compile"] },
  ] },
  { id: "move", name: "Move", kind: "bytecode", tools: [
    { role: "compiler", essential: true, names: ["move", "aptos"] },
  ] },
  { id: "vyper", name: "Vyper", kind: "bytecode", tools: [
    { role: "compiler", essential: true, names: ["vyper", "vyper-json"] },
  ] },
  { id: "opencl", name: "OpenCL", kind: "gpu", tools: [
    { role: "compiler", essential: true, names: ["clinfo", "clang"] },
  ] },
  { id: "hip", name: "HIP", kind: "gpu", tools: [
    { role: "compiler", essential: true, names: ["hipcc"] },
  ] },
  { id: "hlsl", name: "HLSL", kind: "gpu", tools: [
    { role: "compiler", essential: true, names: ["fxc", "dxc"] },
  ] },
  { id: "glsl", name: "GLSL", kind: "gpu", tools: [
    { role: "compiler", essential: true, names: ["glslangValidator", "glslc"] },
  ] },
  { id: "wgsl", name: "WGSL", kind: "gpu", tools: [
    { role: "compiler", essential: true, names: ["naga", "tint", "wgsl-analyzer"] },
  ] },
  { id: "coq", name: "Coq/Rocq", kind: "proof", tools: [
    { role: "compiler", essential: true, names: ["coqc", "coqtop", "rocq"] },
    { role: "build", essential: true, names: ["make", "dune"] },
  ] },
  { id: "lean", name: "Lean", kind: "proof", tools: [
    { role: "compiler", essential: true, names: ["lean", "lake"] },
    { role: "package", names: ["lake"] },
  ] },
  { id: "agda", name: "Agda", kind: "proof", tools: [
    { role: "compiler", essential: true, names: ["agda"] },
    { role: "package", names: ["agda-mode"] },
  ] },
  { id: "isabelle", name: "Isabelle", kind: "proof", tools: [
    { role: "runtime", essential: true, names: ["isabelle"] },
  ] },
  { id: "idris", name: "Idris", kind: "proof", tools: [
    { role: "compiler", essential: true, names: ["idris2", "idris"] },
  ] },
  { id: "logo", name: "Logo", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["logo", "ucblogo"] },
  ] },
  { id: "nix", name: "Nix", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["nix", "nix-instantiate"] },
    { role: "build", names: ["nix-build"] },
  ] },
  { id: "starlark", name: "Starlark", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["bazel", "buck2"] },
  ] },
  { id: "rego", name: "Rego", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["opa"] },
    { role: "test", names: ["opa"] },
  ] },
  { id: "dhall", name: "Dhall", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["dhall", "dhall-to-json", "dhall-to-yaml"] },
  ] },
  // Five rows added after a recount cleared the thousand-repository bar and were missing from the
  // catalogue: a language nobody could ask about is a language this tool silently answered "absent" to.
  // Their kinds use the vocabulary already in use above rather than new names - a configuration language
  // is read by an interpreter here, and a markup language that produces a PDF is compiled.
  { id: "gdscript", name: "GDScript", kind: "interpreted", tools: [
    { role: "runtime", essential: true, names: ["godot", "godot4", "godot-headless"] },
    { role: "formatter", names: ["gdformat"] },
    { role: "linter", names: ["gdlint"] },
  ] },
  { id: "hcl", name: "HCL", kind: "interpreted", tools: [
    { role: "interpreter", essential: true, names: ["terraform", "tofu", "packer"] },
    { role: "formatter", names: ["terraform", "hclfmt"] },
  ] },
  { id: "typst", name: "Typst", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["typst"] },
    { role: "lsp", names: ["tinymist", "typst-lsp"] },
  ] },
  { id: "protocol-buffer", name: "Protocol Buffer", kind: "compiled", tools: [
    { role: "compiler", essential: true, names: ["protoc", "buf"] },
    { role: "build", names: ["buf"] },
  ] },
  { id: "plpgsql", name: "PL/pgSQL", kind: "query", tools: [
    { role: "runtime", essential: true, names: ["psql", "pg_config"] },
  ] },
];

// A version, when the file name or its folder already states one: python3.12, jdk-21, node-v20.
// This is a read of what is written on disk, never the answer to an executed --version.
function versionFromPath(p) {
  const m = String(p || "").match(/(?:^|[\\/_\-.v])(\d+(?:\.\d+){1,3})(?:[\\/_.-]|$)/);
  return m ? m[1] : null;
}

// A catalogue this size must not stat its way through PATH once per name: a hundred languages times four
// names times every folder on PATH is tens of thousands of stat calls, and that would make the tool
// expensive at exactly the moment it is supposed to be free. One readdir per PATH folder builds a
// case-folded name index instead, and every lookup after that is a map hit - same answer, and cheap
// enough that asking before writing code is not a decision anybody has to weigh.
// The cache lives at module scope, not as a property hung on the function. Both work at runtime, but a
// function that carries its own state needs a type assertion at every read site, and there were eight of
// them; a module-level binding says the same thing without one.
let pathIndexCache = null;
function pathIndex() {
  const now = Date.now();
  if (pathIndexCache && now - pathIndexCache.at < 120000) return pathIndexCache.map;
  const map = new Map();
  const dirs = String(process.env.PATH || "").split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
  for (const d of dirs) {
    let names;
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      const key = n.toLowerCase();
      if (!map.has(key)) map.set(key, path.join(d, n));
    }
  }
  pathIndexCache = { at: now, map };
  return map;
}

// The suffixes a bare command name may carry on this platform, folded to match the index above.
function commandSuffixes() {
  if (process.platform !== "win32") return [""];
  return ["", ...String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean).map((s) => s.toLowerCase())];
}

function lookupCommand(map, names) {
  const suffixes = commandSuffixes();
  for (const n of names) {
    const lower = n.toLowerCase();
    for (const sfx of suffixes) {
      const hit = map.get(lower + sfx);
      if (hit) return { name: n, path: hit };
    }
  }
  return null;
}

// One language's toolchain, resolved against this machine.
// What the world says about a language, read once from data/language-adoption.json and shipped with the
// plugin. mim does no network I/O, so these counts were collected while developing and are kept as data
// beside the date they were read: a number without its date is a rumour by the next release.
//
// A language with no entry reports null rather than zero. "Nobody counted it" and "nobody uses it" are
// different claims, and only one of them is worth acting on.
//
// The tier names count repositories and nothing else. The lowest one is called `sparse` rather than `niche`
// on purpose: COBOL, Erlang and VHDL count few public repositories and run banks, exchanges and silicon.
// A thin sample is a thin sample - it is not evidence that the language is small, and a name that says
// otherwise would make the record the thing that misleads.
//
// What the tier decides is whether this catalogue carries the language by default. A count of a thousand
// or more earns a row. Below that, a language is added only with a stated reason - that its users asked,
// or that it is load-bearing somewhere the repository count does not reach - and a user who wants one
// recorded anyway is not stopped: `library_record` takes anything, and the catalogue is a default rather
// than a gate.
const ADOPTION_TIERS = [
  { tier: "mainstream", minRepositories: 500000 },
  { tier: "established", minRepositories: 10000 },
  { tier: "emerging", minRepositories: 1000, caveat: "fewer than 10000 public repositories: a small sample rather than a verdict" },
  { tier: "sparse", minRepositories: 0, caveat: "fewer than 1000 public repositories counted: a thin sample, which says nothing about whether the language matters" },
];

let adoptionCache = null;
function adoptionData() {
  if (adoptionCache) return adoptionCache;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(new URL("../data/language-adoption.json", import.meta.url), "utf8")); } catch { raw = null; }
  adoptionCache = {
    collectedAt: raw && raw.collectedAt ? String(raw.collectedAt) : null,
    source: raw && raw.source ? String(raw.source) : null,
    counts: raw && raw.counts && typeof raw.counts === "object" ? raw.counts : {},
  };
  return adoptionCache;
}

function adoptionOf(id) {
  const data = adoptionData();
  const count = data.counts[id];
  if (typeof count !== "number" || !Number.isFinite(count)) return null;
  const band = ADOPTION_TIERS.find((t) => count >= t.minRepositories) || ADOPTION_TIERS[ADOPTION_TIERS.length - 1];
  const record = { repositories: count, tier: band.tier, collectedAt: data.collectedAt };
  if (band.caveat) record.caveat = band.caveat;
  return record;
}

function scanLanguage(lang, map) {
  const found = [];
  const missing = [];
  for (const t of lang.tools) {
    const hit = lookupCommand(map, t.names);
    if (hit) found.push({ role: t.role, name: hit.name, path: hit.path, essential: !!t.essential, version: versionFromPath(hit.path) });
    else if (t.essential) missing.push(t.role);
  }
  const status = found.length === 0 ? "absent" : missing.length ? "partial" : "ready";
  return { id: lang.id, name: lang.name, kind: lang.kind, status, tools: found, missingRoles: missing, adoption: adoptionOf(lang.id) };
}

// Cached for a minute: the answer changes only when something is installed, and the call is meant to be
// cheap enough that it happens before writing code rather than after.
let scanLanguagesCache = null;
export function scanLanguages() {
  const now = Date.now();
  if (scanLanguagesCache && now - scanLanguagesCache.at < 60000) return scanLanguagesCache.value;
  const map = pathIndex();
  const value = LANGUAGE_CATALOG.map((l) => scanLanguage(l, map));
  scanLanguagesCache = { at: now, value };
  return value;
}