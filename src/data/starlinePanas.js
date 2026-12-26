/**
 * Official Starline / matka chart panas grouped by ank.
 * Ank = (d1 + d2 + d3) % 10. DP uses chart order with 0 last (100, 550).
 */

function pad3(n) {
  return String(n).padStart(3, '0');
}

const SINGLE_PANA_BY_ANK = {
  0: [127, 136, 145, 190, 235, 280, 370, 389, 460, 479, 569, 578].map(pad3),
  1: [128, 137, 146, 236, 245, 290, 380, 470, 489, 560, 579, 678].map(pad3),
  2: [129, 138, 147, 156, 237, 246, 345, 390, 480, 570, 589, 679].map(pad3),
  3: [120, 139, 148, 157, 238, 247, 256, 346, 490, 580, 670, 689].map(pad3),
  4: [130, 149, 158, 167, 239, 248, 257, 347, 356, 590, 680, 789].map(pad3),
  5: [140, 159, 168, 230, 249, 258, 267, 348, 357, 456, 690, 780].map(pad3),
  6: [123, 150, 169, 178, 240, 259, 268, 349, 358, 367, 457, 790].map(pad3),
  7: [124, 160, 278, 179, 250, 269, 340, 359, 368, 458, 467, 890].map(pad3),
  8: [125, 134, 170, 189, 260, 279, 350, 369, 468, 378, 459, 567].map(pad3),
  9: [126, 135, 180, 234, 270, 289, 360, 379, 450, 469, 478, 568].map(pad3),
};

const DOUBLE_PANA_BY_ANK = {
  0: [118, 226, 244, 299, 334, 488, 550, 668, 677].map(pad3),
  1: [119, 155, 100, 227, 335, 344, 399, 588, 669].map(pad3),
  2: [110, 228, 255, 200, 336, 499, 660, 688, 778].map(pad3),
  3: [166, 229, 337, 355, 300, 445, 599, 779, 788].map(pad3),
  4: [112, 220, 266, 338, 446, 455, 400, 699, 770].map(pad3),
  5: [113, 122, 177, 339, 366, 447, 500, 799, 889].map(pad3),
  6: [114, 277, 330, 448, 466, 556, 600, 880, 899].map(pad3),
  7: [115, 133, 188, 223, 377, 449, 557, 566, 700].map(pad3),
  8: [116, 224, 233, 288, 440, 477, 558, 800, 990].map(pad3),
  9: [117, 144, 199, 225, 388, 559, 577, 667, 900].map(pad3),
};

const TRIPLE_PANA_BY_ANK = {
  0: ['000'],
  1: ['777'],
  2: ['444'],
  3: ['111'],
  4: ['888'],
  5: ['555'],
  6: ['222'],
  7: ['999'],
  8: ['666'],
  9: ['333'],
};

const ALL_CHART_PANAS = new Set([
  ...Object.values(SINGLE_PANA_BY_ANK).flat(),
  ...Object.values(DOUBLE_PANA_BY_ANK).flat(),
  ...Object.values(TRIPLE_PANA_BY_ANK).flat(),
]);

function panasForAnk(ank) {
  const d = Number(ank);
  if (!Number.isInteger(d) || d < 0 || d > 9) return [];
  return [
    ...(SINGLE_PANA_BY_ANK[d] || []),
    ...(DOUBLE_PANA_BY_ANK[d] || []),
    ...(TRIPLE_PANA_BY_ANK[d] || []),
  ];
}

function panaAnk(pana) {
  const s = String(pana || '');
  if (!/^\d{3}$/.test(s)) return null;
  return (Number(s[0]) + Number(s[1]) + Number(s[2])) % 10;
}

function isChartPana(pana) {
  return ALL_CHART_PANAS.has(String(pana || ''));
}

module.exports = {
  SINGLE_PANA_BY_ANK,
  DOUBLE_PANA_BY_ANK,
  TRIPLE_PANA_BY_ANK,
  panasForAnk,
  panaAnk,
  isChartPana,
};
