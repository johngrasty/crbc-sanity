// The pictures apps show for a series or a media item (contract section 3): a 16:9 thumbnail for
// lists, YouTube and Facebook, and a wide banner. A series banner goes at the top of its page;
// the website does not show a media item banner. Series and media items share this field:
// artworkField('series') or {...artworkField('mediaItem'), group: 'artwork'}.
import {tryGetImageDimensions} from '@sanity/asset-utils'
import {defineField} from 'sanity'
import {labelLimit} from './limits'

type ArtworkType = 'mediaItem' | 'series'

const descriptions: Record<ArtworkType, {thumbnail: string; banner: string}> = {
  mediaItem: {
    thumbnail:
      "A 16:9 picture, such as 1920 × 1080 pixels, shown with the recording in lists and on YouTube and Facebook. Without one, YouTube and Facebook show the first series' thumbnail.",
    banner:
      'A wide picture, 3:1 at 2400 × 800 pixels or larger. The website does not show it, and no app shows it yet, though the API still sends it. You can leave it empty.',
  },
  series: {
    thumbnail:
      'A 16:9 picture, such as 1920 × 1080 pixels, shown in lists of series. YouTube and Facebook also show it for a recording that has no thumbnail and lists this series first.',
    banner: 'A wide picture for the top of the series page, 3:1 at 2400 × 800 pixels or larger.',
  },
}

// True when width:height is within 2% of 16:9. It compares 9 × width with 16 × height in whole
// numbers, so a picture exactly 2% off still counts.
const isWidescreen = ({width, height}: {width: number; height: number}) =>
  Math.abs(9 * width - 16 * height) * 50 <= 16 * height

// A warning when the thumbnail's picture isn't 16:9. The width and height are the uploaded
// picture's own, which Sanity writes into the asset's ID, as in image-<hash>-1920x1080-jpg. A crop
// or hotspot doesn't change them. An image still uploading reads as 0 × 0 and is skipped.
function thumbnailShape(image: unknown): true | string {
  const dimensions = tryGetImageDimensions(image as Parameters<typeof tryGetImageDimensions>[0])
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) return true
  if (isWidescreen(dimensions)) return true
  const {width, height} = dimensions
  return `This thumbnail is ${width} × ${height} pixels, not 16:9, so apps and YouTube will crop it. Use a picture shaped like 1920 × 1080.`
}

// True when width:height is within 2% of 3:1, the shape the series page and the API serve a
// banner at (2400 × 800). It compares width with 3 × height in whole numbers, so a picture
// exactly 2% off still counts.
const isBannerShape = ({width, height}: {width: number; height: number}) =>
  Math.abs(width - 3 * height) * 50 <= 3 * height

// A warning when the banner's picture isn't 3:1, from the uploaded picture's own size, as the
// thumbnail warning does. A crop or hotspot doesn't change them. An image still uploading reads
// as 0 × 0 and is skipped.
function bannerShape(image: unknown): true | string {
  const dimensions = tryGetImageDimensions(image as Parameters<typeof tryGetImageDimensions>[0])
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) return true
  if (isBannerShape(dimensions)) return true
  const {width, height} = dimensions
  return `This banner is ${width} × ${height} pixels, not 3:1, so it will be cropped to fit. Use a picture shaped like 2400 × 800.`
}

const altField = defineField({
  name: 'alt',
  title: 'Alt text',
  type: 'string',
  description:
    "Describe the picture for people who can't see it. The website does not read this text, and no app reads it yet.",
  validation: (rule) => labelLimit(rule),
})

// Starts a fresh bare rule with no inherited type check, so .warning() applies only to our
// custom shape check while Sanity's built-in image check stays an error on the field's rule.
const bareRule = <T extends object>(rule: T): T => new (rule.constructor as new () => T)()

// The artwork object for one of the two types that have artwork.
export function artworkField(type: ArtworkType) {
  const {thumbnail, banner} = descriptions[type]
  return defineField({
    name: 'artwork',
    title: 'Artwork',
    type: 'object',
    fields: [
      defineField({
        name: 'thumbnail',
        title: 'Thumbnail',
        type: 'image',
        description: thumbnail,
        options: {hotspot: true},
        fields: [altField],
        // The rule Sanity hands the field checks that the value is an image, and .warning() would
        // soften that check too. So that rule stays an error, and the shape warning starts from a
        // bare rule with no checks of its own.
        validation: (rule) => [rule, bareRule(rule).custom(thumbnailShape).warning()],
      }),
      defineField({
        name: 'banner',
        title: 'Banner',
        type: 'image',
        description: banner,
        options: {hotspot: true},
        fields: [altField],
        // As the thumbnail: Sanity's own image check stays an error on the field's rule, and
        // the shape warning starts from a bare rule.
        validation: (rule) => [rule, bareRule(rule).custom(bannerShape).warning()],
      }),
    ],
  })
}
