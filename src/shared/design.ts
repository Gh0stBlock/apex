export const DESIGN_PRESETS = [
  {id: 'ui', label: 'Interface UI', en: 'UI design', description: 'Écrans, applications et parcours.', descriptionEn: 'Screens, apps and user flows.', instruction: 'Create a user-interface design canvas with the screens needed for this brief.'},
  {id: 'animation', label: 'Animation', en: 'Animation', description: 'Mouvement, interactions et prototypes animés.', descriptionEn: 'Motion, interactions and animated prototypes.', instruction: 'Create an interactive animation with working motion, play/pause controls and reduced-motion support.'},
  {id: 'website', label: 'Site web', en: 'Website', description: 'Landing pages et expériences web.', descriptionEn: 'Landing pages and web experiences.', instruction: 'Create a website or landing-page design canvas from this brief.'},
  {id: 'dashboard', label: 'Dashboard', en: 'Dashboard', description: 'Tableaux de bord, métriques et vues de données.', descriptionEn: 'Dashboards, metrics and data views.', instruction: 'Design a dashboard with a clear information hierarchy, charts, metrics and useful controls. Clearly distinguish supplied data from illustrative examples.'},
  {id: 'logo', label: 'Logo et identité', en: 'Logo and brand', description: 'Logos, icônes d’app et identité visuelle.', descriptionEn: 'Logos, app icons and visual identity.', instruction: 'Create original logo and brand identity directions, including clear silhouettes, typography, palette and small-size applications.'},
  {id: 'presentation', label: 'Présentation', en: 'Presentation', description: 'Slides, pitch decks et supports de réunion.', descriptionEn: 'Slides, pitch decks and meeting presentations.', instruction: 'Design a presentation with a coherent narrative, clear slide layouts and an intentional visual system suited to the audience.'},
  {id: 'poster', label: 'Affiche', en: 'Poster', description: 'Affiches, flyers et compositions imprimées.', descriptionEn: 'Posters, flyers and print layouts.', instruction: 'Design a poster or print composition with strong typography, clear visual hierarchy and dimensions suited to its intended use.'},
  {id: 'social', label: 'Visuels sociaux', en: 'Social graphics', description: 'Posts, stories, bannières et campagnes.', descriptionEn: 'Posts, stories, banners and campaigns.', instruction: 'Design social-media graphics for the requested platforms and formats, with consistent branding and readable text at their final sizes.'},
  {id: 'infographic', label: 'Infographie', en: 'Infographic', description: 'Schémas, timelines et explications visuelles.', descriptionEn: 'Diagrams, timelines and visual explanations.', instruction: 'Create an infographic or visual explanation that communicates the supplied information accurately, with legible labels and a clear reading order.'},
  {id: 'illustration', label: 'Illustration', en: 'Illustration', description: 'Illustrations, pictogrammes et univers graphiques.', descriptionEn: 'Illustrations, pictograms and visual worlds.', instruction: 'Create an original illustration or cohesive set of visual assets with a deliberate composition, palette and graphic style.'},
  {id: 'document', label: 'Document et one-pager', en: 'Document and one-pager', description: 'Fiches, rapports visuels et pages de présentation.', descriptionEn: 'One-pagers, visual reports and document layouts.', instruction: 'Design a polished document or one-pager layout with clear editorial hierarchy, readable typography and an appropriate page format.'},
  {id: 'freeform', label: 'Création libre', en: 'Freeform', description: 'Partir d’une idée, sans format imposé.', descriptionEn: 'Start with an idea, without a fixed format.', instruction: 'Create a visual design canvas from this brief.'}
] as const

export type DesignPreset = (typeof DESIGN_PRESETS)[number]['id']
export interface DesignInput {preset: DesignPreset; brief: string}

export function isDesignPreset(value: unknown): value is DesignPreset {
  return DESIGN_PRESETS.some((preset) => preset.id === value)
}

export function designBrief(preset: DesignPreset, brief: string): string {
  const request = brief.trim()
  if (!request || request.length > 20000 || !isDesignPreset(preset)) throw new Error('Brief Design invalide.')
  const privacy = 'Keep the result private.'
  const direction = DESIGN_PRESETS.find((option) => option.id === preset)!.instruction
  return `${direction} ${privacy}\n\nBrief:\n${request}`
}
