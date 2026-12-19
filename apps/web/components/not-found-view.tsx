import { Button } from '@pick-league/ui/components/ui/button';
import Image from 'next/image';
import Link from 'next/link';
import { Centered } from './centered';

/** League's "Does Not Compute" summoner emote (Blitzcrank; Community Dragon), shipped with the web app. */
const EMOTE = { src: '/emotes/does-not-compute.webp', size: 160 } as const;

/** What an address that is no page of the app shows, in place of the views. */
export function NotFoundView() {
  return (
    <Centered label="Page not found">
      <Image
        // Served as shipped: a small webp, twice the size shown for sharp high-DPI screens.
        unoptimized
        src={EMOTE.src}
        width={EMOTE.size}
        height={EMOTE.size}
        alt={'A puzzled Blitzcrank with a question mark, League\'s "Does Not Compute" emote'}
        className="size-40 object-contain"
      />
      <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
        404
      </span>
      <h1 className="text-xl font-semibold text-balance">Does not compute</h1>
      <p className="text-sm text-balance text-muted-foreground">
        There is no page at this address.
      </p>
      <Button render={<Link href="/" />} variant="outline" size="sm" className="mt-1">
        Back to the tier list
      </Button>
    </Centered>
  );
}
