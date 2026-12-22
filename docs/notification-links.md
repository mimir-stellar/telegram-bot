# Notification link safety

Every notification renderer (MarkdownV2 `formatEvent`, Telegram HTML
`formatEventHtml`, plain text `formatPlainTextEvent`, both malformed-payload
fallbacks, and the inline keyboard) decides whether a URL may become a
clickable link through one shared policy in
[`src/notifications/link-safety.ts`](../src/notifications/link-safety.ts).

## Allowed links

| Link | Source | Allowed scheme |
| --- | --- | --- |
| Transaction explorer (`tx` footer link and explorer button) | `STELLAR_EXPLORER_BASE_URL` (default `https://stellar.expert/explorer`) + 64-hex tx hash | `https:` |
| Mimir web app button | `MIMIR_APP_URL` + `/claims/<id>` or `/squads/<id>` | `https:` |

`SAFE_LINK_PROTOCOLS` is `["https:"]`. A URL is linked only when it also:

- parses as a URL with a host,
- carries no userinfo (`user:pass@`),
- contains no whitespace, control, bidi-override or zero-width characters,
- is at most `MAX_LINK_LENGTH` (2048) characters.

`STELLAR_EXPLORER_BASE_URL` and `MIMIR_APP_URL` are validated at config load
with the same policy, so a value the renderers would never link fails fast
instead of silently dropping links. Both must be `https:` URLs without
userinfo, unsafe characters, or excessive length. `MIMIR_APP_URL` remains
optional. The `mock` profile is the only exception: it also accepts a loopback
`http:` URL (`127.0.0.1`, `localhost`, `::1`). A non-loopback `http:` URL, or a
loopback `http:` URL outside the mock profile, is rejected at startup.

Hand-built config objects bypass load-time validation. If their base URL fails
the policy (for example `http:` or `javascript:`), notifications render the
inert `tx` label instead of a link.

## Unsafe links render as inert text

When an event has a well-formed transaction hash but its URL fails the policy
(for example a hand-built config with `javascript:`, `data:`, `tg:`, `file:` or
`http:` origins), the renderers keep the `tx` label but drop the link:

| Renderer | Safe URL | Unsafe URL |
| --- | --- | --- |
| MarkdownV2 footer / fallback | `_ledger 42_ · [tx](https://…)` | `_ledger 42_ · tx` |
| HTML footer / fallback | `<i>ledger 42</i> · <a href="https://…">tx</a>` | `<i>ledger 42</i> · tx` |
| Plain text | `ledger 42` + `tx: https://…` | `ledger 42` |
| Inline keyboard | explorer / app button | no button |

The rejected URL is never echoed into the message. An event with no hash
renders no `tx` part at all, as before. The fallbacks previously emitted an
empty `[tx]()` for a malformed hash; they now render inert `tx` text too.

MarkdownV2 link targets are escaped with `escapeMdLinkUrl` (`)` and `\`), and
HTML `href` values with `escapeHtmlAttr`.

## Adding a new link

Route any new URL through `safeLinkUrl()` (or `linkHtml()` for HTML) rather
than checking the protocol inline, and add a case to
`tests/link-safety.test.mjs`.
