// Labels, kept apart from the rendering for the same reason the compression plugin splits its page:
// the page runs in a sandboxed iframe that cannot import modules, so each file is a classic script
// that attaches one global.
globalThis.ContextThinnerStrings = {
window: (n) => "last " + n + " requests",
updated: "updated ",
live: "updating on its own",
stale: "no snapshot to read",
saving: "Saved",
token: "Tokens",
request: "Requests",
engines: "Engines",
cutTok: " cut",
out: "out ",
withSavings: " saved something",
p50: "p50 ",
p95: "p95 ",
on: "on",
off: "off",
tokUnit: " tok",
empty: "No request in the last three days. The numbers appear after the next one.",
noStats: "no numbers yet",
note: "tok = bytes/4 (estimate) · the provider's cache is not counted here",
engineNote: "change engines with: magpie plugin options context-thinner",
}
