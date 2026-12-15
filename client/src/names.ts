const ADJ = ["quiet", "brisk", "amber", "lucky", "tidy", "woolly", "mossy", "sunny", "salty", "plum", "rusty", "jolly"];
const NOUN = ["otter", "heron", "badger", "comet", "maple", "kettle", "walrus", "pigeon", "lantern", "turnip", "falcon", "cactus"];

const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];

export function randomRoom(): string {
  return `${pick(ADJ)}-${pick(NOUN)}-${Math.floor(Math.random() * 90 + 10)}`;
}

export function randomName(): string {
  const n = pick(NOUN);
  return `${pick(ADJ)} ${n}`.replace(/\b\w/g, (c) => c.toUpperCase());
}

export function randomId(): string {
  return Math.random().toString(36).slice(2, 10).padEnd(8, "0");
}
