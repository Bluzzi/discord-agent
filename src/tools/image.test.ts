import type { ToolExecutionOptions } from "#/utils/ai-tool";
import { assert, describe, it } from "@effect/vitest";
import { OpenRouterPricing } from "#/integrations/openrouter.helper-pricing";
import { ImageError, makeImageTools } from "#/tools/image";
import { Effect } from "effect";

const pricing = OpenRouterPricing.of({ acceptsImages: () => Effect.succeed(true), computeUsagePrices: () => Effect.die("unused") });
const renderImage = (html: string, size: { width?: number; height?: number | null } = {}) => Effect.gen(function* () {
  const { image_render: tool } = yield* makeImageTools();
  return yield* tool.execute({ html, width: size.width ?? 1080, height: size.height ?? null }, {} as ToolExecutionOptions);
}).pipe(Effect.provideService(OpenRouterPricing, pricing));
const errorMessage = (html: string) => Effect.flip(renderImage(html)).pipe(Effect.map((error) => error instanceof ImageError ? error.message : String(error)));
const pngSize = (data: Buffer) => ({ width: data.readUInt32BE(16), height: data.readUInt32BE(20) });

describe("image_render", () => {
  it.effect("renders the design system example of the description as a 2x PNG", () => Effect.gen(function* () {
    const { data, mediaType, canShowFile } = yield* renderImage(`
      <div class="bs-page"><bloc titre="Activité vocale" icone="activite" accent="course" reperes="Novembre|Décembre">
        <carte><chiffre-cle libelle="Temps en vocal" valeur="42h10" evolution="+18 %" reference="35h44"></chiffre-cle><barres-avant-apres avant="35.7" avant-texte="35h44" apres="42.2" apres-texte="42h10"></barres-avant-apres></carte>
        <carte-repere titre="Record" valeur="12 décembre" detail="6h12 en vocal"></carte-repere>
      </bloc></div>
    `);
    assert.strictEqual(mediaType, "image/png");
    assert.strictEqual(pngSize(data).width, 2160);
    assert.isTrue(canShowFile);
  }));

  it.effect("renders free HTML at the requested size", () => Effect.gen(function* () {
    const { data } = yield* renderImage(`<div style="flex: 1; display: grid; place-items: center; background: linear-gradient(#ff7a1a, #a07cff)"><h1>Soirée jeux</h1></div>`, { width: 800, height: 1000 });
    assert.deepStrictEqual(pngSize(data), { width: 1600, height: 2000 });
  }));

  it.effect("caps the image height", () => Effect.gen(function* () {
    const { data } = yield* renderImage(`<div style="height: 20000px"></div>`);
    assert.strictEqual(pngSize(data).height, 12000);
  }));

  it.effect("reports an invalid component to the model", () => Effect.gen(function* () {
    const messages = yield* Effect.forEach([
      `<bloc></bloc>`,
      `<icone nom="pizza"></icone>`,
      `<bloc titre="A"><carte><matrice-jours valeurs="48|47" mois="SEPT:3"></matrice-jours></carte></bloc>`,
      `<bloc titre="A"><carte><tableau colonnes="Mois|/km"><ligne>Septembre</ligne></tableau></carte></bloc>`,
      `<bloc titre="A"><carte><barres-par-mois titre="Messages"><mois nom="NOV" valeur="12" texte="12"></mois></barres-par-mois></carte></bloc>`,
      `<bloc titre="A"><carte><barres-avant-apres avant="1" avant-texte="1" apres="2" apres-texte="12 847 msg"></barres-avant-apres></carte></bloc>`,
    ], errorMessage);
    assert.deepStrictEqual(messages, [
      "<bloc>: missing attribute \"titre\"",
      "<icone>: unknown icon \"pizza\"",
      "<matrice-jours>: \"mois\" counts 3 days but \"valeurs\" has 2",
      "<tableau>: each <ligne> needs 2 cells",
      "<barres-par-mois>: needs at least two <mois>, use <chiffre-cle> for a single value",
      "<barres-avant-apres>: \"apres-texte\" must be at most 8 characters, put the unit in the title",
    ]);
  }));

  it.effect("reports a misplaced design system tag to the model", () => Effect.gen(function* () {
    const messages = yield* Effect.forEach([
      `<chiffre-cle libelle="Messages" valeur="12"></chiffre-cle>`,
      `<bloc titre="A"><chiffre-cle libelle="Messages" valeur="12"></chiffre-cle></bloc>`,
      `<carte></carte>`,
      `<bloc titre="A"><carte><carte-repere titre="Record" valeur="12"></carte-repere></carte></bloc>`,
      `<bloc titre="A"><carte><bloc titre="B"></bloc></carte></bloc>`,
    ], errorMessage);
    assert.deepStrictEqual(messages, [
      "<chiffre-cle>: must be inside a <carte>",
      "<chiffre-cle>: must be inside a <carte>",
      "<carte>: must be inside a <bloc>",
      "<carte-repere>: cannot be inside <carte>, place it in the <bloc>",
      "<bloc>: cannot be inside <carte>",
    ]);
  }));

  it.effect("accepts cards wrapped in regular HTML inside a bloc", () => Effect.gen(function* () {
    const { data } = yield* renderImage(`
      <bloc titre="Sommeil" icone="lune" accent="sommeil">
        <carte><chiffre-cle libelle="Score" valeur="80" unite="/100"></chiffre-cle></carte>
        <div style="display: flex; flex-direction: column; gap: var(--espace-cartes)">
          <carte-repere titre="Début du lever régulier" valeur="27 septembre"></carte-repere>
          <carte><chiffre-cle libelle="Temps éveillé" valeur="14" unite="min"></chiffre-cle></carte>
        </div>
      </bloc>
    `);
    assert.strictEqual(pngSize(data).width, 2160);
  }));
});
