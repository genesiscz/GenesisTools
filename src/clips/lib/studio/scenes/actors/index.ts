import type { Actor } from "../actor";
import { Cloud } from "./cloud";
import { Drop } from "./drop";
import { Elephant } from "./elephant";
import { Fire } from "./fire";
import { Fish } from "./fish";
import { Glass } from "./glass";
import { House } from "./house";
import { Ice } from "./ice";
import { Level } from "./level";
import { Molecule } from "./molecule";
import { Moon } from "./moon";
import { Particle } from "./particle";
import { Person } from "./person";
import { Ray } from "./ray";
import { Rock } from "./rock";
import { Salt } from "./salt";
import { Sun } from "./sun";
import { Tower } from "./tower";
import { Tree } from "./tree";
import { Wind } from "./wind";

export const ACTOR_IDS = [
    "drop",
    "salt",
    "sun",
    "moon",
    "cloud",
    "wind",
    "rock",
    "ice",
    "fire",
    "molecule",
    "particle",
    "ray",
    "person",
    "elephant",
    "fish",
    "tree",
    "house",
    "tower",
    "glass",
    "level",
] as const;
export type ActorId = (typeof ACTOR_IDS)[number];

/** Everybody who can play. A new one is a file with a class, a name above and a line here. */
export const ACTORS: Readonly<Record<ActorId, Actor>> = {
    drop: new Drop(),
    salt: new Salt(),
    sun: new Sun(),
    moon: new Moon(),
    cloud: new Cloud(),
    wind: new Wind(),
    rock: new Rock(),
    ice: new Ice(),
    fire: new Fire(),
    molecule: new Molecule(),
    particle: new Particle(),
    ray: new Ray(),
    person: new Person(),
    elephant: new Elephant(),
    fish: new Fish(),
    tree: new Tree(),
    house: new House(),
    tower: new Tower(),
    glass: new Glass(),
    level: new Level(),
};
