import type {Rule, UrlRule} from 'sanity'

export const navigationUriOptions = {
  allowRelative: true,
  scheme: ['http', 'https', 'mailto', 'tel', 'sms'],
}

export function validateNavigationLink(value: unknown): true | string {
  if (value == null || value === '') return true
  if (typeof value !== 'string' || /[\s\\\u0000-\u001f\u007f]/.test(value))
    return 'Use a URL without spaces or backslashes'
  if (value.startsWith('//')) return 'Start website links with https:// or a single /'
  if (/^[/#?]/.test(value)) return true
  try {
    const url = new URL(value)
    if (
      ['http:', 'https:', 'mailto:', 'tel:', 'sms:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return true
  } catch {
    /* Return the editor guidance below. */
  }
  return 'Use a path such as /about, an anchor such as #contact, or an http, https, mailto, tel or sms URL'
}

// With allowRelative, Sanity resolves bare words and //host against http://sanity.
// Require a link prefix, leaving the scheme allowlist to uri(). Descriptor regexes lose flags.
const prefix = /$|\/(?!\/)|[?#]|[a-zA-Z][a-zA-Z0-9+.-]*:/
const characters = /[^\s\\\u0000-\u001f\u007f]*$/

// The same base treats http:host and http:/host as paths. Keep valid shorthand, but
// check for a host, no credentials and a port in 0..65535. Studio's standalone URL
// parser still needs to validate the host (e.g. IP addresses and international names).
const shorthand = /[hH][tT][tT][pP]:(?!\/\/)/
const host = /\[[\da-fA-F:.]+\]|(?:%[\da-fA-F]{2}|[^%/?#@:[\]<>^|])+/
const port = /0*(?:\d{0,4}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])/
const authority = `/?(?::?@)?(?:${host.source})(?::${port.source})?(?:[/?#]|$)`
const linkShape = new RegExp(
  `^(?=${prefix.source})(?!${shorthand.source}(?!${authority}))${characters.source}`,
)

// Return one chained rule. Sanity's descriptor converter replaces a function returning
// an array with a custom placeholder and adds the default absolute-only URL rule.
export function navigationLink(rule: UrlRule) {
  // URL values use Sanity's string validators, but UrlRule omits regex from its type.
  return (rule as Rule)
    .uri(navigationUriOptions)
    .regex(linkShape, 'path, anchor, query or URL without spaces or backslashes')
    .custom((value) => {
      // Don't report a second format error for a value the built-in rule already rejected.
      const result = validateNavigationLink(value)
      return result === true || !linkShape.test(String(value || '')) ? true : result
    })
}

export function requiredNavigationLink(rule: UrlRule) {
  return navigationLink(rule.required())
}
