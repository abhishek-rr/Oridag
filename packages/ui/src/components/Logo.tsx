// Oridag's logo. The source files are in docs/assets/brand/.
// The colour logo is served as an image (public/logo.svg) so its gradient ids never clash in the page.

export function ColorLogo({ size = 24 }: { size?: number }) {
  return <img className="logo" src="./logo.svg" width={size} height={Math.round((size * 630) / 690)} alt="" draggable={false} />;
}

/** The single-colour logo. It takes the surrounding text colour. */
export function MonoLogo({ size = 24 }: { size?: number }) {
  return (
    <svg className="logo" viewBox="0 0 600 546" width={size} height={Math.round((size * 546) / 600)} fill="currentColor" aria-hidden="true">
      <path d="M36 359C31 343 32 325 32 303V239C32 200 44 170 71 144L150 64C175 40 210 29 244 29H370C406 29 438 43 463 70L536 146C550 162 557 176 551 192C546 208 533 222 489 263L291 53Q281 43 273 50Q269 54 277 62L359 145H278C250 145 230 153 211 171L63 322C50 336 42 348 36 359Z" />
      <path d="M176 232L67 338C44 361 46 387 64 411L124 478C148 501 177 516 213 516H324C308 507 296 497 282 482L199 389C182 370 174 345 174 321Z" />
      <path d="M562 191C572 207 576 226 576 244V312C576 344 562 374 538 398L461 478C435 503 398 517 368 516C343 515 325 506 304 483L214 382Q225 388 242 388H342C371 388 391 378 410 359L538 240C551 227 560 209 562 191Z" />
    </svg>
  );
}
