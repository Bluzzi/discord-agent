import type { ToolResultPart } from "ai";
import { OpenRouterPricing } from "#/integrations/openrouter.helper-pricing";
import { effectTool } from "#/utils/ai-tool";
import { bilanStatsAssets, bilanStatsIcons, parseBilanStatsHtml } from "#/utils/bilan-stats";
import { conversationFilePart } from "#/utils/conversation-file";
import { env } from "#/utils/env";
import dedent from "dedent";
import { Effect, Schema } from "effect";
import { createElement } from "react";
import { render } from "takumi-js";

const pixelRatio = 2;
const maxHeight = 6000;

export class ImageError extends Schema.TaggedError<ImageError>()("ImageError", { message: Schema.String }) {}

export const makeImageTools = Effect.fn("makeImageTools")(function* () {
  const pricing = yield* OpenRouterPricing;
  const OPENROUTER_MODEL = yield* env.OPENROUTER_MODEL;

  return {
    image_render: effectTool({
      description: dedent`
      Create an image from HTML and CSS: poster, announcement, card, ranking, infographic, chart, stat report, etc. Prefer it over the sandbox for any designed image made of text, numbers, shapes or charts. Returns a fileId to attach with discord_sendReply, and shows you the image when your model accepts images: check it and render again to fix any overflow, overlap or inconsistent figure before sending.
      Supports flexbox, grid, absolute positioning, gradients, inline SVG, and inline style or <style> with classes. No JavaScript, remote images, remote fonts or emoji. In inline SVG, use literal colors instead of classes and var().
      The page defaults to a dark background and white text. Fonts: Geist as var(--font-sans), Geist Mono as var(--font-mono).

      For stats and reports, use the Bilan Stats design system: wrap blocs in <div class="bs-page"> on a 1080 px width and use these tags (lists use "|", omit optional attributes):
      Layout: <bloc> at the top level, <carte> and <carte-repere> in a <bloc>, components in a <carte>.
      - <bloc titre icone accent reperes="Septembre|Décembre"> groups cards in a 620 px left column and a right column. accent: coeur, sommeil, course, neutre or a CSS color, inherited by its components. reperes="" hides the period labels.
      - <carte large centre>: card holding components; large spans both columns.
      - <carte-repere titre valeur detail icone>: the one fact to remember, at most one per image.
      - <chiffre-cle libelle valeur unite evolution reference neutre>: big number with its change "vs reference". The change is green unless neutre is set.
      - <pastille neutre>text</pastille>
      - <barres-avant-apres avant="3.73" avant-texte="3,73" apres="0.94" apres-texte="0,94" max>. Bar texts have at most 8 characters.
      - <barres-par-mois titre icone evolution neutre max> with at least two children <mois nom="SEPT" valeur="146" texte="2h26">. Share max across measures of the same unit.
      - <matrice-jours valeurs="48|47||46" mois="SEPT:30|OCT:31" min max graduations="60|50">: one value per day, empty when unmeasured.
      - <tableau colonnes="Mois|/km|bpm" surligner> with children <ligne>Septembre|5:58|151</ligne>. Highlights the last row by default.
      - <definitions> with children <terme nom formule>explanation</terme>, for a legend bloc at the bottom.
      - <icone nom taille couleur>. Icons: ${bilanStatsIcons.join(", ")}.
      Tokens, also usable in any image: fond, bloc, carte, trait, texte, texte-doux, texte-secondaire, avant, coeur, sommeil, course, progres, espace-cartes, espace-carte, rayon-carte.
      In this design system, write in French with neutral, factual wording, no logo or catchy title. Use a decimal comma, the minus sign "−", "46,33 bpm", "−8,4 %", "6h41", "33 min", "5:43 /km". Give each number its unit and starting value. Green marks an improvement only. Example:
      <div class="bs-page"><bloc titre="Activité vocale" icone="activite" accent="course" reperes="Novembre|Décembre">
        <carte><chiffre-cle libelle="Temps en vocal" valeur="42h10" evolution="+18 %" reference="35h44"></chiffre-cle><barres-avant-apres avant="35.7" avant-texte="35h44" apres="42.2" apres-texte="42h10"></barres-avant-apres></carte>
        <carte-repere titre="Record" valeur="12 décembre" detail="6h12 en vocal"></carte-repere>
      </bloc></div>
    `,
      inputSchema: Schema.Struct({
        html: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(50_000)).annotate({ description: "Page content" }),
        width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(200), Schema.isLessThanOrEqualTo(2048)).annotate({ description: "Width in CSS pixels", default: 1080 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(1080))),
        height: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(200), Schema.isLessThanOrEqualTo(maxHeight))).annotate({ description: "Height in CSS pixels, or null to fit the content", default: null }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
      }),
      execute: ({ html, width, height }) => Effect.gen(function* () {
      // Convert the HTML, reporting an invalid design system tag to the model:
        const content = yield* Effect.try({
          try: () => parseBilanStatsHtml(html),
          catch: (cause) => new ImageError({ message: cause instanceof Error ? cause.message : String(cause) }),
        });
        const page = createElement("div", {
          style: { width, height: height ?? undefined, maxHeight, overflow: "hidden", display: "flex", flexDirection: "column", background: "var(--fond)", color: "var(--texte)", fontFamily: "var(--font-sans)" },
        }, content);

        // Render the page without fetching any remote resource:
        const image = yield* Effect.tryPromise({
          try: (signal) => render(page, {
            width: width * pixelRatio,
            ...(height === null ? {} : { height: height * pixelRatio }),
            devicePixelRatio: pixelRatio,
            format: "png",
            css: bilanStatsAssets.css,
            fonts: bilanStatsAssets.fonts,
            emoji: false,
            images: { allowUrl: () => false, throwOnError: false },
            signal,
          }),
          catch: (cause) => new ImageError({ message: `Rendering failed: ${cause instanceof Error ? cause.message : String(cause)}` }),
        }).pipe(Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail(new ImageError({ message: "Rendering timed out" })) }));

        return { data: Buffer.from(image), filename: "image.png", mediaType: "image/png", canShowFile: yield* pricing.acceptsImages(OPENROUTER_MODEL) };
      }),
      toModelOutput: ({ toolCallId, output: { data, filename, mediaType, canShowFile } }) => {
        // Show the image to a model that accepts images, so it can check the rendering:
        const content: Extract<ToolResultPart["output"], { type: "content" }>["value"] = [
          conversationFilePart(toolCallId, { data, filename, mediaType }, { contentIncluded: canShowFile }),
        ];
        if (canShowFile) {
          const file = { type: "file" as const, data: { type: "data" as const, data }, mediaType, filename };
          content.push(file);
        }
        return { type: "content", value: content };
      },
    }),
  };
});
