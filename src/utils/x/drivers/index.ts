import { defineDrivers } from "./define";
import { fx } from "./fx";
import { guest } from "./guest";
import { oembed } from "./oembed";
import { vx } from "./vx";

/** The drivers that need no browser and no account, in the order they are asked. */
export const X_HTTP_DRIVERS = defineDrivers({ fx, guest, vx, oembed });
