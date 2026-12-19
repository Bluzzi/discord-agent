import type { DOMNode, HTMLReactParserOptions } from "html-react-parser";
import type { CSSProperties, ReactElement, ReactNode } from "react";
import parse, { domToReact, Element } from "html-react-parser";
import { readFileSync } from "node:fs";

// Bilan Stats design system: stat reports on a dark background, 1080 px wide.
// Its components are HTML tags such as <bloc> or <chiffre-cle>, mixed with regular HTML.

const assetsUrl = new URL("../assets/bilan-stats/", import.meta.url);
const tokensCss = readFileSync(new URL("tokens.css", assetsUrl), "utf8");

/** Stylesheets and fonts to pass to the Takumi renderer */
export const bilanStatsAssets = {
  css: [tokensCss, readFileSync(new URL("components.css", assetsUrl), "utf8")],
  fonts: [{ name: "Geist Mono", data: readFileSync(new URL("geist-mono.woff2", assetsUrl)) }],
};

// Lucide paths (ISC license), copied from the design system bundle:
const heart = "M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z";
const icons: Record<string, (string | [number, number, number])[]> = {
  coeur: [heart, "M3.22 12H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27"],
  lune: ["M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"],
  course: ["M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z", "M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z", "M16 17h4", "M4 13h4"],
  info: [[12, 12, 10], "M12 16v-4", "M12 8h.01"],
  reveil: [[12, 13, 8], "M12 9v4l2 2", "M5 3 2 6", "m22 6-3-3", "M6.38 18.7 4 21", "M17.64 18.67 20 21"],
  lit: ["M2 4v16", "M2 8h18a2 2 0 0 1 2 2v10", "M2 17h20", "M6 8v9"],
  soleil: [[12, 12, 4], "M12 2v2", "M12 20v2", "m4.93 4.93 1.41 1.41", "m17.66 17.66 1.41 1.41", "M2 12h2", "M20 12h2", "m6.34 17.66-1.41 1.41", "m19.07 4.93-1.41 1.41"],
  sablier: ["M5 22h14", "M5 2h14", "M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22", "M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"],
  activite: ["M22 12h-4l-3 9L9 3l-3 9H2"],
};

/** Names of the icons available in the design system */
export const bilanStatsIcons = Object.keys(icons);

// The accent of a bloc reaches its children through the --accent variable:
const accents: Record<string, string> = { coeur: "var(--coeur)", sommeil: "var(--sommeil)", course: "var(--course)", neutre: "var(--texte-doux)" };
const accentStyle = (accent: string | undefined, extra?: CSSProperties) => ({ ...(accent === undefined ? {} : { "--accent": accents[accent] ?? accent }), ...extra }) as CSSProperties;

// Takumi applies no CSS class or var() inside an SVG, so SVG colors are resolved from the tokens:
const tokens = Object.fromEntries([...tokensCss.matchAll(/--([\w-]+):\s*([^;]+);/gu)].map(([, name = "", value = ""]) => [name, value.trim()]));
const paint = (value: string, accent: string | undefined): string => value.replace(/var\(--([\w-]+)\)/gu, (_, name: string) => {
  if (name === "accent") return paint(accents[accent ?? "neutre"] ?? accent ?? "", undefined);
  return paint(tokens[name] ?? "", accent);
});
const mix = (first: string, second: string, firstShare: number) => {
  const channels = (hex: string) => [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
  const secondChannels = channels(second);
  return `#${channels(first).map((channel, index) => Math.round(channel * firstShare + (secondChannels[index] ?? 0) * (1 - firstShare)).toString(16).padStart(2, "0")).join("")}`;
};

const Icone = ({ nom, taille = 22, couleur = "var(--texte-secondaire)", accent }: { nom: string; taille?: number; couleur?: string; accent?: string }) => (
  <svg className="bs-icone" width={taille} height={taille} viewBox="0 0 24 24" fill="none" stroke={paint(couleur, accent)} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    {(icons[nom] ?? []).map((shape) => Array.isArray(shape) ? <circle key={shape.join()} cx={shape[0]} cy={shape[1]} r={shape[2]} /> : <path key={shape} d={shape} />)}
  </svg>
);

const Bloc = ({ titre, icone, accent = "neutre", reperes, children }: { titre: string; icone?: string; accent?: string; reperes: string[] | null; children: ReactNode }) => (
  <section className="bs-bloc" style={accentStyle(accent)}>
    <header className="bs-bloc-tete">
      <div className="bs-bloc-titre">
        {icone === undefined ? null : <Icone nom={icone} taille={24} couleur="var(--accent)" accent={accent} />}
        <h2>{titre}</h2>
      </div>
      {reperes === null ? null : (
        <div className="bs-reperes">
          <span>
            <i style={{ background: "var(--avant)" }} />
            {reperes[0]}
          </span>
          <span>
            <i style={{ background: "var(--accent)" }} />
            {reperes[1]}
          </span>
        </div>
      )}
    </header>
    <div className="bs-bloc-grille">{children}</div>
  </section>
);

const Carte = ({ large, centre, children }: { large: boolean; centre: boolean; children: ReactNode }) => (
  <div className={`bs-carte${large ? " bs-carte-large" : ""}${centre ? " bs-carte-centre" : ""}`}>{children}</div>
);

const CarteRepere = ({ titre, valeur, detail, icone = "reveil", accent }: { titre: string; valeur: string; detail?: string; icone?: string; accent?: string }) => (
  <div className="bs-carte bs-carte-repere" style={accentStyle(accent)}>
    <div className="bs-repere-tete">
      <Icone nom={icone} couleur="var(--accent)" accent={accent} />
      <h3>{titre}</h3>
    </div>
    <strong>{valeur}</strong>
    {detail === undefined ? null : <span>{detail}</span>}
  </div>
);

const ChiffreCle = ({ libelle, valeur, unite, evolution, reference, progres }: { libelle: string; valeur: string; unite?: string; evolution?: string; reference?: string; progres: boolean }) => (
  <div className="bs-chiffre">
    <h3>{libelle}</h3>
    <strong>
      {valeur}
      {unite === undefined ? null : <small>{unite}</small>}
    </strong>
    {evolution === undefined ? null : (
      <span className="bs-evolution">
        <b className={progres ? "" : "bs-neutre"}>{evolution}</b>
        {reference === undefined ? "" : ` vs ${reference}`}
      </span>
    )}
  </div>
);

const Pastille = ({ progres, children }: { progres: boolean; children: ReactNode }) => (
  <span className={`bs-pastille${progres ? "" : " bs-pastille-neutre"}`}>{children}</span>
);

const Barre = ({ valeur, max, texte, couleur, fort, mois }: { valeur: number; max: number; texte: string; couleur: string; fort: boolean; mois?: string }) => (
  <div className={`bs-barre${fort ? " bs-fort" : ""}${mois === undefined ? "" : " bs-avec-mois"}`}>
    {mois === undefined ? null : <span className="bs-mois">{mois}</span>}
    <div className="bs-piste"><div style={{ width: `${String(Math.max(0, Math.min(100, valeur / max * 100)))}%`, background: couleur }} /></div>
    <span className="bs-valeur">{texte}</span>
  </div>
);

type Mesure = { valeur: number; texte: string };

const BarresAvantApres = ({ avant, apres, max, accent }: { avant: Mesure; apres: Mesure; max?: number; accent?: string }) => {
  const scale = max ?? Math.max(avant.valeur, apres.valeur);
  return (
    <div className="bs-avant-apres" style={accentStyle(accent)}>
      <Barre valeur={avant.valeur} max={scale} texte={avant.texte} couleur="var(--avant)" fort={false} />
      <Barre valeur={apres.valeur} max={scale} texte={apres.texte} couleur="var(--accent)" fort />
    </div>
  );
};

const BarresParMois = ({ titre, icone, evolution, progres, mois, max, accent }: { titre: string; icone?: string; evolution?: string; progres: boolean; mois: (Mesure & { mois: string })[]; max?: number; accent?: string }) => {
  const scale = max ?? Math.max(...mois.map(({ valeur }) => valeur));

  // Go from the starting color to the accent, through the sleep steps when there are four months:
  const monthColor = (index: number) => {
    if (index === 0) return "var(--avant)";
    if (index === mois.length - 1) return "var(--accent)";
    if (accent === "sommeil" && mois.length === 4) return index === 1 ? "var(--sommeil-etape-1)" : "var(--sommeil-etape-2)";
    return mix(paint("var(--accent)", accent), paint("var(--avant)", accent), index / (mois.length - 1));
  };

  return (
    <div className="bs-par-mois" style={accentStyle(accent)}>
      <div className="bs-par-mois-tete">
        <div>
          {icone === undefined ? null : <Icone nom={icone} />}
          <span>{titre}</span>
        </div>
        {evolution === undefined ? null : <Pastille progres={progres}>{evolution}</Pastille>}
      </div>
      {mois.map((month, index) => (
        <Barre key={month.mois} mois={month.mois} valeur={month.valeur} max={scale} texte={month.texte} couleur={monthColor(index)} fort={index === mois.length - 1} />
      ))}
    </div>
  );
};

const MatriceJours = ({ jours, graduations, min, max, accent }: { jours: { mois: string; valeur: number | null }[]; graduations: number[]; min?: number; max?: number; accent?: string }) => {
  // Draw one column per day and one cell per unit:
  const step = 5.5;
  const side = 4.3;
  const values = jours.flatMap(({ valeur }) => valeur === null ? [] : [valeur]);
  const bottom = min ?? Math.min(...values);
  const top = max ?? Math.max(...values);
  const rows = Math.round(top - bottom) + 1;
  const width = jours.length * step;
  const height = rows * step;

  // Label each month at its first day:
  const months: { nom: string; x: number }[] = [];
  for (const [index, day] of jours.entries()) {
    if (months.at(-1)?.nom !== day.mois) months.push({ nom: day.mois, x: index * step });
  }

  // Color the first month, the months in between and the last month:
  const first = months[0]?.nom;
  const last = months.at(-1)?.nom;
  const accentBackground = accent !== undefined && accent !== "coeur" ? mix(paint("var(--accent)", accent), paint("var(--carte)", accent), 0.45) : paint("var(--coeur-fond)", accent);
  const tones = (month: string) => {
    if (month === last) return { value: paint("var(--accent)", accent), column: accentBackground };
    if (month === first) return { value: paint("var(--matrice-avant)", accent), column: paint("var(--matrice-avant-fond)", accent) };
    return { value: paint("var(--matrice-milieu)", accent), column: paint("var(--matrice-milieu-fond)", accent) };
  };
  const empty = paint("var(--matrice-vide)", accent);

  return (
    <div className="bs-matrice" style={accentStyle(accent)}>
      <div style={{ position: "relative", height }}>
        <svg width={width} height={height} viewBox={`0 0 ${String(width)} ${String(height)}`}>
          {jours.map((_, column) => Array.from({ length: rows }, (_, row) => (
            <rect key={`${String(column)}-${String(row)}`} x={column * step} y={row * step} width={side} height={side} rx={1} fill={empty} />
          )))}
          {jours.map((day, index) => {
            if (day.valeur === null) return null;
            const tone = tones(day.mois);
            const y = Math.round(top - day.valeur) * step;
            return (
              <g key={`${day.mois}-${String(y)}-${String(index * step)}`}>
                <path d={`M${String(index * step + side / 2)} ${String(height)}V${String(y + step)}`} strokeWidth={side} strokeDasharray="0 1.2 4.3 0" stroke={tone.column} />
                <rect x={index * step} y={y} width={side} height={side} rx={1} fill={tone.value} />
              </g>
            );
          })}
        </svg>
        {graduations.map((value) => <span key={value} className="bs-graduation" style={{ top: (top - value) * step + step / 2 }}>{value}</span>)}
      </div>
      <div className="bs-matrice-mois" style={{ width }}>
        {months.map((month, index) => <span key={month.nom} style={index === months.length - 1 ? { right: 0, color: "var(--accent)" } : { left: month.x }}>{month.nom}</span>)}
      </div>
    </div>
  );
};

// A grid instead of the bundle's <table>, which Takumi does not lay out:
const firstColumn: CSSProperties = { textAlign: "left", paddingLeft: 0 };
const Tableau = ({ colonnes, lignes, surligner, accent }: { colonnes: string[]; lignes: string[][]; surligner?: number; accent?: string }) => {
  const highlighted = surligner ?? lignes.length - 1;
  return (
    <div className="bs-tableau" style={accentStyle(accent, { gridTemplateColumns: `minmax(0, 1fr) repeat(${String(colonnes.length - 1)}, auto)` })}>
      {colonnes.map((column, index) => <span key={column} className="bs-tableau-entete" style={index === 0 ? firstColumn : undefined}>{column}</span>)}
      {lignes.map((row, rowIndex) => row.map((cell, cellIndex) => (
        <span key={`${String(rowIndex)}-${String(cellIndex)}`} className={rowIndex === highlighted ? "bs-tableau-cellule bs-surligne" : "bs-tableau-cellule"} style={cellIndex === 0 ? firstColumn : undefined}>{cell}</span>
      )))}
    </div>
  );
};

const Definitions = ({ termes }: { termes: { terme: string; texte: string; formule?: string }[] }) => (
  <div className="bs-definitions">
    {termes.map(({ terme, texte, formule }) => (
      <div key={terme}>
        <h3>{terme}</h3>
        <p>{texte}</p>
        {formule === undefined ? null : <code>{formule}</code>}
      </div>
    ))}
  </div>
);

// Read the attributes of a design system tag, where lists are separated by "|":
const fail = (tag: string, problem: string): never => {
  throw new Error(`<${tag}>: ${problem}`);
};
const required = (node: Element, name: string) => node.attribs[name] ?? fail(node.name, `missing attribute "${name}"`);
const list = (value: string) => value.split("|").map((item) => item.trim());
const number = (node: Element, name: string) => {
  const value = node.attribs[name];
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value.replace(",", "."));
  return Number.isFinite(parsed) ? parsed : fail(node.name, `"${name}" is not a number`);
};
const childElements = (node: Element, name: string) => node.children.filter((child): child is Element => child instanceof Element && child.name === name);
const textOf = (node: Element): string => node.children.map((child) => child instanceof Element ? textOf(child) : "data" in child ? child.data : "").join("").trim();
const icon = (node: Element, name: string) => {
  const value = node.attribs[name];
  if (value === undefined || icons[value] !== undefined) return value;
  return fail(node.name, `unknown icon "${value}"`);
};
const barText = (node: Element, name: string) => {
  const value = required(node, name);
  return value.length <= 8 ? value : fail(node.name, `"${name}" must be at most 8 characters, put the unit in the title`);
};
const closestLayoutTag = (node: Element): string | undefined => {
  if (!(node.parent instanceof Element)) return undefined;
  if (["bloc", "carte", "carte-repere"].includes(node.parent.name)) return node.parent.name;
  return closestLayoutTag(node.parent);
};
const blocAccent = (node: Element): string | undefined => {
  if (!(node.parent instanceof Element)) return undefined;
  if (node.parent.name === "bloc") return node.parent.attribs.accent;
  return blocAccent(node.parent);
};

// Replace each design system tag with its component, and leave the other HTML as is:
const tags: Record<string, (node: Element, accent: string | undefined, children: () => ReactNode) => ReactElement> = {
  "bloc": (node, accent, children) => {
    const reperes = node.attribs.reperes === undefined ? ["Septembre", "Décembre"] : list(node.attribs.reperes);
    return <Bloc titre={required(node, "titre")} icone={icon(node, "icone")} accent={accent} reperes={reperes.length === 2 ? reperes : null}>{children()}</Bloc>;
  },
  "carte": (node, _, children) => <Carte large={"large" in node.attribs} centre={"centre" in node.attribs}>{children()}</Carte>,
  "carte-repere": (node, accent) => <CarteRepere titre={required(node, "titre")} valeur={required(node, "valeur")} detail={node.attribs.detail} icone={icon(node, "icone")} accent={accent} />,
  "chiffre-cle": (node) => <ChiffreCle libelle={required(node, "libelle")} valeur={required(node, "valeur")} unite={node.attribs.unite} evolution={node.attribs.evolution} reference={node.attribs.reference} progres={!("neutre" in node.attribs)} />,
  "pastille": (node) => <Pastille progres={!("neutre" in node.attribs)}>{textOf(node)}</Pastille>,
  "barres-avant-apres": (node, accent) => (
    <BarresAvantApres
      avant={{ valeur: number(node, "avant") ?? fail(node.name, "missing attribute \"avant\""), texte: barText(node, "avant-texte") }}
      apres={{ valeur: number(node, "apres") ?? fail(node.name, "missing attribute \"apres\""), texte: barText(node, "apres-texte") }}
      max={number(node, "max")}
      accent={accent}
    />
  ),
  "barres-par-mois": (node, accent) => {
    const months = childElements(node, "mois").map((month) => ({ mois: required(month, "nom"), valeur: number(month, "valeur") ?? fail("mois", "missing attribute \"valeur\""), texte: barText(month, "texte") }));
    if (months.length < 2) return fail(node.name, "needs at least two <mois>, use <chiffre-cle> for a single value");
    return <BarresParMois titre={required(node, "titre")} icone={icon(node, "icone")} evolution={node.attribs.evolution} progres={!("neutre" in node.attribs)} mois={months} max={number(node, "max")} accent={accent} />;
  },
  "matrice-jours": (node, accent) => {
    // Expand "SEPT:30|OCT:31" into one month name per day:
    const values = list(required(node, "valeurs"));
    const days = list(required(node, "mois")).flatMap((entry) => {
      const [name = "", count = ""] = entry.split(":");
      const total = Number(count);
      return Number.isInteger(total) && total > 0 ? Array.from({ length: total }, () => name) : fail(node.name, `invalid month "${entry}"`);
    });
    if (days.length !== values.length) return fail(node.name, `"mois" counts ${String(days.length)} days but "valeurs" has ${String(values.length)}`);
    if (days.length > 366) return fail(node.name, "at most 366 days");

    const jours = days.map((mois, index) => {
      const value = values[index] ?? "";
      if (value === "") return { mois, valeur: null };
      const parsed = Number(value.replace(",", "."));
      return Number.isFinite(parsed) ? { mois, valeur: parsed } : fail(node.name, `"${value}" is not a number`);
    });
    const measured = jours.flatMap(({ valeur }) => valeur === null ? [] : [valeur]);
    if (measured.length === 0) return fail(node.name, "needs at least one value");
    const rows = (number(node, "max") ?? Math.max(...measured)) - (number(node, "min") ?? Math.min(...measured));
    if (rows < 0 || rows > 100) return fail(node.name, "the range between min and max must be 0 to 100 units");

    const graduations = node.attribs.graduations === undefined ? [] : list(node.attribs.graduations).map(Number).filter(Number.isFinite);
    return <MatriceJours jours={jours} graduations={graduations} min={number(node, "min")} max={number(node, "max")} accent={accent} />;
  },
  "tableau": (node, accent) => {
    const colonnes = list(required(node, "colonnes"));
    const lignes = childElements(node, "ligne").map((row) => list(textOf(row)));
    if (colonnes.length < 2) return fail(node.name, "needs at least two columns");
    if (lignes.some((row) => row.length !== colonnes.length)) return fail(node.name, `each <ligne> needs ${String(colonnes.length)} cells`);
    return <Tableau colonnes={colonnes} lignes={lignes} surligner={number(node, "surligner")} accent={accent} />;
  },
  "definitions": (node) => <Definitions termes={childElements(node, "terme").map((term) => ({ terme: required(term, "nom"), texte: textOf(term), formule: term.attribs.formule }))} />,
  "icone": (node, accent) => <Icone nom={icon(node, "nom") ?? fail(node.name, "missing attribute \"nom\"")} taille={number(node, "taille")} couleur={node.attribs.couleur} accent={accent} />,
};

const componentTags = new Set(["chiffre-cle", "barres-avant-apres", "barres-par-mois", "matrice-jours", "tableau", "definitions"]);

const parserOptions: HTMLReactParserOptions = {
  replace(node) {
    if (!(node instanceof Element)) return;

    // Drop images so that rendering never fetches a remote file:
    if (node.name === "img") return <></>;

    // Pass stylesheets as text, which Takumi reads, instead of dangerouslySetInnerHTML:
    if (node.name === "style") return <style>{textOf(node)}</style>;

    const tag = tags[node.name];
    if (tag === undefined) return;

    // Check where the tag sits: blocs at the top, cards in a bloc, components in a card:
    const container = closestLayoutTag(node);
    if (node.name === "bloc" && container !== undefined) return fail(node.name, `cannot be inside <${container}>`);
    if ((node.name === "carte" || node.name === "carte-repere") && container !== "bloc") {
      return fail(node.name, container === undefined ? "must be inside a <bloc>" : `cannot be inside <${container}>, place it in the <bloc>`);
    }
    if (componentTags.has(node.name) && container !== "carte") return fail(node.name, "must be inside a <carte>");

    return tag(node, node.attribs.accent ?? blocAccent(node), () => domToReact(node.children as DOMNode[], parserOptions));
  },
};

/** Convert HTML that mixes regular tags with design system tags, throwing an Error that names an invalid tag */
export const parseBilanStatsHtml = (html: string) => parse(html, parserOptions);
