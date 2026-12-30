import assert from 'node:assert/strict'
import {test} from 'node:test'
import {
  convertToDefinition,
  schemaSummaryFromSetSynchronization,
} from '@sanity/schema-descriptor-utils'
import {createSchemaFromManifestTypes, DescriptorConverter} from '@sanity/schema/_internal'
import {validateDocument} from '@sanity/validation'
import {createSchema, pathToString} from 'sanity'
import {schemaTypes} from '../schemaTypes'
import {createHarness, type TestDocument} from './harness.ts'

const studio = createHarness()
// The Studio manifest already had the right rules before this fix. Round-trip the
// deployment descriptor instead, including hoisted fields and serialized regexes.
const schema = createSchema({name: 'default', types: schemaTypes})
const descriptor = await new DescriptorConverter().get(schema)
const summary = schemaSummaryFromSetSynchronization(descriptor)
const manifest = convertToDefinition(JSON.parse(JSON.stringify(summary)), {format: 'manifest'})
const restored = createSchemaFromManifestTypes(manifest)

async function builtInErrors(doc: TestDocument) {
  assert.ok(restored.get(doc._type))
  const {markers} = await validateDocument({
    schema: restored,
    document: {_createdAt: '', _updatedAt: '', _rev: 'test', ...doc},
    customValidation: false,
  })
  return markers
    .filter(({level}) => level === 'error')
    .map(({path, message}) => ({path: pathToString(path), message}))
}

const home = (primary: unknown, secondary = primary) => ({
  _id: 'drafts.homePage',
  _type: 'homePage',
  hero: {
    primaryCTA: {text: 'Visit', link: primary},
    secondaryCTA: {text: 'About', link: secondary},
  },
})
const connect = (primary: unknown, secondary = primary) => ({
  _id: 'drafts.connectPage',
  _type: 'connectPage',
  hero: {
    buttons: {
      primary: {text: 'Contact', href: primary},
      secondary: {text: 'Cards', href: secondary},
    },
  },
})

test('the deployed built-ins and Studio accept both Home paths and both Connect anchors', async () => {
  for (const doc of [home('/visit', '/about'), connect('#contact', '#connect-cards')]) {
    for (const validate of [builtInErrors, studio.validate]) {
      const links = async (value: TestDocument) =>
        (await validate(value)).filter(({path}) => /\.(link|href)$/.test(path))
      assert.deepEqual(await links(doc), [])
      // A missing path or skipped field would also produce no errors.
      const blank = doc._type === 'homePage' ? home('') : connect('')
      assert.deepEqual(
        (await links(blank)).map(({message}) => message),
        ['Required', 'Required'],
      )
    }
  }
})

const primaryErrors = async (link: unknown) => {
  const doc = home(link, '/about')
  const messages = (markers: {path: string; message: string}[]) =>
    markers.filter(({path}) => path === 'hero.primaryCTA.link').map(({message}) => message)
  return {builtIn: messages(await builtInErrors(doc)), full: messages(await studio.validate(doc))}
}

test('relative and absolute navigation links keep the same allowed forms', async () => {
  for (const value of [
    '/',
    '/visit?from=connect#map',
    '#contact',
    '?query',
    'https://example.org/a',
    'http://eepurl.com/i1IYM-/',
    'mailto:office@example.org',
    'tel:+15555550123',
    'sms:+15555550123',
    'SMS://+15555550123;?&body=text',
    'http:example.org',
    'http:@example.org:00065535',
    'http:/%65xample.org:0',
    'HTTP:/[::1]:8080/path',
    'mailto:',
    '/a%zz',
  ]) {
    assert.deepEqual(await primaryErrors(value), {builtIn: [], full: []}, value)
  }
})

test('unsafe or malformed links fail built-ins and Studio without extra format errors', async () => {
  const guidance =
    'Use a path such as /about, an anchor such as #contact, or an http, https, mailto, tel or sms URL'
  const shape = 'Does not match "path, anchor, query or URL without spaces or backslashes"-pattern'
  const scheme = 'Does not match allowed protocols/schemes'
  for (const [value, ...expected] of [
    ['javascript:alert(1)', scheme, guidance],
    ['data:text/plain,hello', scheme, guidance],
    ['ftp://example.org', scheme, guidance],
    ['https://user:pass@example.org', 'Username/password not allowed', guidance],
    ['http://', 'Not a valid URL', guidance],
    ['https://bad domain', 'Not a valid URL', shape],
    ...[
      '//host',
      '///host',
      'about',
      '../about',
      '#con tact',
      '/\\host',
      '/bad\n',
      '/bad\u0000',
      '?x=\u007f',
      'http:',
      'http:/',
      'http:user@host',
      'http:/host:bad',
      'http:bad%',
      'http:host:65536',
      'http:host:99999',
    ].map((s) => [s, shape]),
    ['', 'Required'],
  ]) {
    const {builtIn, full} = await primaryErrors(value)
    assert.ok(builtIn.length, value)
    assert.deepEqual(full, expected, value)
  }
  for (const value of [undefined, null, false, 123, {}]) {
    const {builtIn, full} = await primaryErrors(value)
    assert.ok(builtIn.length && full.length, String(value))
  }
})

test('Studio still checks standalone HTTP hosts even when Sanity resolves them as paths', async () => {
  for (const value of ['http:127.0.0.999', 'http:[1:2]', 'http:%FF']) {
    const {builtIn, full} = await primaryErrors(value)
    assert.deepEqual(builtIn, [], value)
    assert.equal(full.length, 1, value)
  }
})

test('optional links stay optional and partner logo URLs still require absolute URLs', async () => {
  for (const validate of [builtInErrors, studio.validate]) {
    for (const href of [undefined, '', '#contact', '//host']) {
      const markers = await validate({
        _id: 'homePage',
        _type: 'homePage',
        bentoSection: {cards: [{_key: 'a', _type: 'bentoCard', button: {text: 'Go', href}}]},
        logoCloud: {logos: [{_key: 'b', _type: 'object', url: '/visit'}]},
      })
      assert.equal(
        markers.filter(({path}) => path.endsWith('.button.href')).length,
        href === '//host' ? 1 : 0,
      )
      assert.deepEqual(
        markers.filter(({path}) => path.endsWith('.url')).map(({message}) => message),
        ['Not a valid URL'],
      )
    }
  }
})

type Field = {
  name?: string
  type: string
  fields?: Field[]
  of?: Field[]
  validation?: {rules: {flag: string; constraint?: unknown}[]}[]
}

test('all 28 navigation fields serialize the same checks and retain their requiredness', () => {
  const required = [
    'hero.primaryCTA.link',
    'hero.secondaryCTA.link',
    'connectPage.hero.buttons.primary.href',
    'connectPage.hero.buttons.secondary.href',
    'connectPage.connectCards.cards[].href',
    'servicesPage.ministries.programs[].link',
    'beliefsPage.hero.taglineLink.href',
    'mainMenu.items[].link',
    'mainMenu.items[].children[].link',
    'footerMenu.categories[].items[].link',
    'footerSettings.callToAction.button.href',
  ]
  const optional = [
    'bentoCard.button.href',
    'visitPage.faq.contactInfo.href',
    'connectPage.smsCta.linkHref',
    ...[
      'beliefsPage.hero',
      'beliefsPage.cta',
      'givingPage.hero',
      'visitPage.hero',
      'servicesPage.hero',
      'servicesPage.cta',
      'connectPage.newsletterCta',
    ].flatMap((section) =>
      ['primaryButton', 'secondaryButton'].map((button) => section + '.' + button + '.href'),
    ),
  ]
  const urls = new Map<string, Field>()
  function walk(field: Field, path: string) {
    if (field.type === 'url') urls.set(path, field)
    for (const child of field.fields ?? []) walk(child, path + '.' + child.name)
    for (const member of field.of ?? []) walk(member, path + '[]')
  }
  for (const type of manifest.types) walk(type, type.name)
  const checks = urls.get('hero.primaryCTA.link')?.validation?.[0].rules.slice(1)
  assert.ok(checks)
  assert.deepEqual(
    checks.map(({flag}) => flag),
    ['uri', 'regex', 'custom'],
  )
  assert.deepEqual(checks[0].constraint, {
    options: {allowRelative: true, scheme: ['http', 'https', 'mailto', 'tel', 'sms']},
  })
  const requiredChecks = [{flag: 'presence', constraint: 'required'}, ...checks]
  for (const path of required)
    assert.deepEqual(urls.get(path)?.validation, [{level: 'error', rules: requiredChecks}], path)
  for (const path of optional)
    assert.deepEqual(urls.get(path)?.validation, [{level: 'error', rules: checks}], path)
})
