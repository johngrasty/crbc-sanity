import {defineField, defineType, getPublishedId} from 'sanity'
import {SlidersHorizontal} from 'lucide-react'
import {utf8Bytes} from './bytes'
import {checkCharacters, LABEL_MAX_LENGTH, labelLimit} from './limits'
import {itemLimit, noRepeats, referencedId} from './lists'

// The one document media-ops reads, opened from Media settings in the Media section. A create
// intent URL can still open a form for another one under a random ID, so any other ID is an
// error and can't publish.
const MEDIA_SETTINGS_ID = 'mediaSettings'

// The placeholders media-ops fills in when it renders a YouTube or Facebook title.
const placeholders = ['{title}', '{series}', '{speaker}', '{date}']

// A placeholder is a {, then anything but braces, then a }.
const placeholderPattern = /\{[^{}]*\}/g

// Each placeholder in a template that media-ops doesn't fill in, named once.
function unknownPlaceholders(template: string): string[] {
  const found = template.match(placeholderPattern) ?? []
  return [...new Set(found)].filter((placeholder) => !placeholders.includes(placeholder))
}

// The braces left in a template once its placeholders are taken out: '', '{', '}' or '{}'.
function strayBraces(template: string): string {
  const rest = template.replace(placeholderPattern, '')
  return ['{', '}'].filter((brace) => rest.includes(brace)).join('')
}

const strayBraceProblems: Record<string, string> = {
  '{': 'A { has no closing }',
  '}': 'A } has no opening {',
  '{}': "A { or } isn't part of a placeholder",
}

// Contract section 9.6 says Studio limits the footer to 1,000 UTF-8 bytes. media-ops fits the
// item's link, the footer and the body into a 5,000-byte description, in that order of priority.
const FOOTER_MAX_BYTES = 1000

const listOf = (items: string[], conjunction: 'and' | 'or') =>
  items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`

const recurringPlaceholders = ['{date}']
// Longest US medium calendar date rendered by formatCalendarDate (e.g. "Sept 30, 2026" / "Sep 30, 2026").
const LONGEST_RENDERED_DATE = 'Sep 30, 2026'

function recurringTitlePatternRules() {
  return [
    (rule: Parameters<typeof labelLimit>[0]) =>
      rule.custom((value) => {
        if (typeof value !== 'string' || !value) return true
        return checkCharacters(
          value.replaceAll('{date}', LONGEST_RENDERED_DATE).trim(),
          LABEL_MAX_LENGTH,
        )
      }),
    (rule: Parameters<typeof labelLimit>[0]) =>
      rule.custom((value) => {
        if (typeof value !== 'string' || !value) return true
        const found = value.match(placeholderPattern) ?? []
        const unknown = [...new Set(found)].filter((item) => !recurringPlaceholders.includes(item))
        if (!unknown.length) return true
        const what = unknown.length === 1 ? "isn't a placeholder" : "aren't placeholders"
        return `${listOf(unknown, 'and')} ${what}. Use {date} or plain text.`
      }),
    (rule: Parameters<typeof labelLimit>[0]) =>
      rule.custom((value) => {
        if (typeof value !== 'string' || !value) return true
        const stray = strayBraces(value)
        return stray ? `${strayBraceProblems[stray]}. Use {date}, or remove the brace.` : true
      }),
  ]
}

const recurringSlotField = (
  name: 'sunday' | 'wednesday',
  title: string,
  titleDescription: string,
) =>
  defineField({
    name,
    title,
    type: 'object',
    fields: [
      defineField({
        name: 'enabled',
        title: 'Schedule automatically',
        type: 'boolean',
        description: 'Turn off to pause generating this weekly service.',
      }),
      defineField({
        name: 'titlePattern',
        title: 'Default title pattern',
        type: 'string',
        description: titleDescription,
        validation: (rule) => recurringTitlePatternRules().map((build) => build(rule)),
      }),
      defineField({
        name: 'defaultSeries',
        title: 'Default series',
        type: 'array',
        description:
          'Series added to generated items for this slot. Put the primary series first, because YouTube and Facebook titles use the first one.',
        of: [{type: 'reference', to: [{type: 'series'}]}],
        validation: (rule) => [
          itemLimit(rule, 10, 'series'),
          noRepeats(rule, referencedId, 'This series is already listed.'),
        ],
      }),
      defineField({
        name: 'defaultSpeakers',
        title: 'Default speakers',
        type: 'array',
        description: 'Speakers added to generated items for this slot, up to 10.',
        of: [{type: 'reference', to: [{type: 'speaker'}]}],
        validation: (rule) => [
          itemLimit(rule, 10, 'speakers'),
          noRepeats(rule, referencedId, 'This speaker is already listed.'),
        ],
      }),
    ],
  })

export default defineType({
  name: 'mediaSettings',
  title: 'Media settings',
  type: 'document',
  icon: SlidersHorizontal,
  validation: (rule) =>
    rule.custom((document) =>
      !document || getPublishedId(document._id) === MEDIA_SETTINGS_ID
        ? true
        : "This copy of the media settings isn't used. Edit Media settings in the Media section instead.",
    ),
  fields: [
    defineField({
      name: 'socialTitleTemplate',
      title: 'Video title pattern',
      type: 'string',
      description:
        'The pattern for video titles on YouTube and Facebook. Use {title}, {series}, {speaker} and {date} for the media item\'s details. An empty placeholder drops out with its separator, and titles stop at 100 characters. For example, {title}, {series} becomes "The Good Shepherd, Psalms".',
      initialValue: '{title}, {series}',
      validation: (rule) => [
        rule.required(),
        labelLimit(rule),
        rule.custom((value) => {
          const unknown = value ? unknownPlaceholders(value) : []
          if (!unknown.length) return true
          const what = unknown.length === 1 ? "isn't a placeholder" : "aren't placeholders"
          return `${listOf(unknown, 'and')} ${what}. Use ${listOf(placeholders, 'or')}.`
        }),
        rule.custom((value) => {
          const stray = value ? strayBraces(value) : ''
          if (!stray) return true
          return `${strayBraceProblems[stray]}. Use ${listOf(placeholders, 'or')}, or remove the brace.`
        }),
      ],
    }),
    defineField({
      name: 'socialDescriptionFooter',
      title: 'Video description footer',
      type: 'text',
      description:
        "Plain text added to the end of every YouTube and Facebook description. The item's link goes after it. Up to 1,000 bytes. Accented letters and emoji take 2 to 4 bytes each.",
      rows: 4,
      validation: (rule) =>
        rule.custom((value) => {
          const bytes = value ? utf8Bytes(value) : 0
          if (bytes <= FOOTER_MAX_BYTES) return true
          return `The footer is ${bytes.toLocaleString('en-US')} bytes. Shorten it to ${FOOTER_MAX_BYTES.toLocaleString('en-US')} bytes or less. Accented letters and emoji take 2 to 4 bytes each.`
        }),
    }),
    defineField({
      name: 'recurringServices',
      title: 'Recurring services',
      type: 'object',
      description:
        'Defaults used by the weekly automatic scheduler and the Recurring services backup tool to keep upcoming Sunday morning and Wednesday night services populated.',
      fields: [
        defineField({
          name: 'enabled',
          title: 'Enable automatic recurring services',
          type: 'boolean',
          description: 'Defaults to on when unset. Turn off to pause weekly generation.',
        }),
        defineField({
          name: 'weeksAhead',
          title: 'Weeks ahead to keep scheduled',
          type: 'number',
          description: 'Whole number from 1 to 12. Defaults to 4 weeks ahead.',
          validation: (rule) => [
            rule.integer().error('Enter a whole number of weeks.'),
            rule.min(1).max(12).error('Enter between 1 and 12 weeks.'),
          ],
        }),
        recurringSlotField(
          'sunday',
          'Sunday morning (9:00 AM)',
          'Placeholder title for generated Sunday services, such as "Sunday Morning Service - {date}". Editing the title in Studio automatically switches Publication policy from Manual to Automatic.',
        ),
        recurringSlotField(
          'wednesday',
          'Wednesday night (6:30 PM)',
          'Title for generated Wednesday services, such as "Wednesday Bible Study". Optional {date} placeholder.',
        ),
      ],
    }),
  ],
  preview: {
    prepare() {
      return {title: 'Media settings'}
    },
  },
})
