# Overworld concentric design: decision sheet for Zee (Lane GE, brief 717)

Map: `concentric-map-current-vs-proposed.png` (made by `tools/concentric_map.py` from `game/data/world_layout.json`
and `docs/reports/1.2.3900/decided-layout-proposal.json`; one scale, north up, scale bar 1 km).
Left is the world as built today. Right is the proposal. **The proposed numbers are not locked; Zee confirms them here.**

## What Zee locked (Dec 20/21, brief 717) and how each side meets it

| Lock | Current | Proposed |
| --- | --- | --- |
| Meru / Tartaria at the centre, inner wilds green | mesa r 190, moat 200-232, plains to 600 | kept; inner wilds 232-520 |
| Nest from the middle out: Kami Village (with mini Kami City), village ring, Ring Line, Kami City, Big City | Kami City and Kami Village are two point towns side by side (bearings 236/240) | rings: mini Kami City 520-555, Kami Village 520-600, village 600-760, Ring Line 781 (kept exactly), Kami City 795-860 |
| Big City wraps the village ring, four named quadrants | four discs on the diagonals at 1,050 m, each covering 20-23 deg of its 90 | one ring 860-1,160 in four 90 deg sectors (Transit+Tech NE, Casino+Arcade+Stadium SE, Toon City SW, Embassy of Realms NW); rivers run on the seams |
| Quads larger, farther, own-world scale | round r 448 at 1,250 m; overlaps the massive wall by 18 m | round r 900 at 2,140 m (2.54 km2 each, 4x); the existing quad place kept whole in the middle |
| Outer wall larger | 1,680-1,720, height 60 | 3,100-3,150, height 90 |
| Four full rivers through the design to Meru | 570 m stubs, moat to each quad's shore | moat (232) to the outer wall's gap on each axis: 2,868 m each; bridges at the Ring Line and roads; the 6-hour N-S/E-W swap stays |
| Boats between regions only while the ice gap is open (timed) | the massive wall's 4 gaps are always open; ferries ignore timing | a timed ice bridge in each outer-wall gap (cycle 1,440 s, open 240 s, one game clock so P1 and P2 see the same); boats travel only on the rivers |
| Wilds, second ice ring, outer regions | 1,720-2,300; 2,300-2,330; 2,330-3,000 (8) | 3,150-3,750; 3,750-3,780; 3,780-4,450 (8); overworld zone r 4,500 |
| Wilds lands (sand sea, outback, swamp+savanna, rainforest) | on the diagonals, hidden under the in-between wilds | in the cardinal major wilds (Lane WI #1276, approved by GE with a 50 m clear corridor on each axis for G4/G5) |

## Questions for Zee

1. Are the proposed band numbers right (right panel), or should any band be wider or narrower?
2. Quad scale: r 900 at 2,140 m (4x today's area). Bigger, smaller, or keep it?
3. Timed bridge: open 240 s of every 1,440 s (about 4 of every 24 minutes). Other numbers?
4. Kami Village and the mini Kami City sharing 520-600, with the mini city as its inner belt: OK?

## Build order once the numbers are confirmed (G1-G5, 3900 report section 5)

G1 bands and Kami nest. G2 Big City sectors (streamed per quadrant, with Lane PS). G3 quads and outer bands (waits on
Lane PS's altitude/streaming rule; WorldShift save migration). G4 rivers. G5 timed bridges and river-only boats.
G6 collider fixes run alongside. Every round: before/after map shots from the game and the World Map Editor, and
Cloud CPU benchmark rows; no new per-frame cost (far = cheap/LOD).
