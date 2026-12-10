import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createHarness} from './harness.ts'

// The Connect page's hero buttons jump to sections on the same page. Sanity's own validation, as
// the Studio runs it, must accept those anchors in a navigation link field, along with the paths,
// web addresses and mailto, tel and sms links it already takes.
const studio = createHarness()

const connectPage = (primary: string, secondary: string) => ({
  _id: 'drafts.connectPage',
  _type: 'connectPage',
  hero: {
    buttons: {
      primary: {text: 'Get in Touch', href: primary},
      secondary: {text: 'Connect Cards', href: secondary},
    },
  },
})

const hrefErrors = async (primary: string, secondary = primary) =>
  (await studio.validate(connectPage(primary, secondary))).filter(
    ({level, path}) => level === 'error' && path.startsWith('hero.buttons.'),
  )

test('a Connect hero button may link to an anchor on the same page', async () => {
  assert.deepEqual(await hrefErrors('#contact', '#connect-cards'), [])
})

test('a Connect hero button still takes paths, web addresses and mailto, tel and sms links', async () => {
  for (const href of [
    '/about',
    '/visit?from=connect#map',
    'https://example.org/a',
    'http://eepurl.com/i1IYM-/',
    'mailto:office@example.org',
    'tel:+15555550123',
    'sms:+15555550123',
  ])
    assert.deepEqual(await hrefErrors(href), [], href)
})

test('a Connect hero button still refuses unsafe and malformed links', async () => {
  for (const href of ['javascript:alert(1)', '//evil.example', 'about', '#con tact'])
    assert.ok((await hrefErrors(href)).length > 0, href)
})
