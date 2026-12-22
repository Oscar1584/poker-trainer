/** What the Look panel offers. Colours and shapes are in looks.css, chip colours in styles.css, animations in motion/. */
export interface Choice {
  id: string;
  name: string;
  note: string;
}

export const LOOKS: Choice[] = [
  { id: 'today', name: 'Classic', note: 'Dark or light, plain and calm.' },
  { id: 'carpet', name: 'Casino carpet', note: 'The mustard, orange and teal carpet of a 1970s casino floor.' },
  { id: 'riviera', name: 'Riviera', note: 'A seafront casino: striped awning, white walls, blue water and tomato red.' },
  { id: 'print', name: 'Screen print', note: 'A cheap two-pass poster where the colour has slipped off its black outline.' },
  { id: 'cardbox', name: 'Card box', note: 'The box a deck comes in: red lattice, white paper and fine ruled borders.' },
  { id: 'bus', name: 'Night bus', note: 'Red paintwork, dark windows with rubber seals and a yellow destination blind.' },
  { id: 'drum', name: 'Drum machine', note: 'Warm grey casing, corner screws and chunky orange and yellow keys.' },
  { id: 'pool', name: 'Pool hall', note: 'Tournament blue cloth, walnut rails with sights and a block of chalk.' },
  { id: 'sweets', name: 'Sweet shop', note: 'Pistachio, raspberry and vanilla, with candy stripes and a scalloped paper bag.' },
  { id: 'swiss', name: 'Swiss poster', note: 'White paper, black type set tight, and one big block of red.' },
  { id: 'court', name: 'Clay court', note: 'Orange clay, white lines and the dark green net with its white tape.' },
  { id: 'ticket', name: 'Boat ticket', note: 'Pink riverboat tickets with torn edges and heavy black slab type.' },
  { id: 'tote', name: 'Tote board', note: 'A racetrack board with black flaps, off white letters and amber odds.' },
  { id: 'clay', name: 'Clay chips', note: 'Oatmeal paper with pressed shapes and the striped edge of a chip stack.' },
  { id: 'fob', name: 'Key fob', note: 'An old hotel key tag in navy and cream enamel, with a hole at the top.' },
  { id: 'fruit', name: 'Fruit machine', note: 'A turquoise cabinet from the 1960s with chrome trim and cherry red.' },
  { id: 'cardroom', name: 'Card room', note: 'Burgundy leather and small engraved brass plates.' },
];

/** 'auto' takes the colour that belongs to the look. */
export const CHIP_COLOURS: Pick<Choice, 'id' | 'name'>[] = [
  { id: 'auto', name: 'To match' },
  { id: 'red', name: 'Red' },
  { id: 'blue', name: 'Blue' },
  { id: 'green', name: 'Green' },
  { id: 'black', name: 'Black' },
  { id: 'white', name: 'White' },
  { id: 'purple', name: 'Purple' },
  { id: 'orange', name: 'Orange' },
  { id: 'pink', name: 'Pink' },
  { id: 'yellow', name: 'Yellow' },
  { id: 'teal', name: 'Teal' },
];

export const MOTIONS: Choice[] = [
  { id: 'tilt-roll', name: 'Tilt and roll', note: 'The switch tips and a chip rolls down to your choice.' },
  { id: 'stack-slide', name: 'Stack slide', note: 'A stack of chips is shoved over, then settles.' },
  { id: 'spread', name: 'Spread', note: 'A line of chips is fanned out, then swept up at your choice.' },
  { id: 'chip-riffle', name: 'Chip riffle', note: 'Two short stacks are riffled into one.' },
  { id: 'card-flip', name: 'Card flip', note: 'Cards cover your choice, turn up one by one, then show its name.' },
  { id: 'peek', name: 'Peek at the corner', note: 'One corner is lifted for a look at your two cards.' },
  { id: 'fan', name: 'Fan', note: 'A hand of five opens into a fan on the way over.' },
  { id: 'cut', name: 'Cut the pack', note: 'The top half of the pack is carried over, and the rest goes on top.' },
  { id: 'riffle', name: 'Riffle shuffle', note: 'Two half packs drop into each other card by card.' },
  { id: 'fold', name: 'Fold over', note: 'A paper flap folds over onto the next choice.' },
  { id: 'plain', name: 'Classic', note: 'No animation: the colour changes at once.' },
];
