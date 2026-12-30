/** Where a browser finds Appliance. The server and all it checks are the same for each way in. */

export interface Way {
  /** What it is called in the log. */
  readonly name: string;
  /**
   * This computer's own addresses, which no other computer reaches. A browser may
   * try any of them for `host`. Not every computer has more than the first.
   */
  readonly addresses: readonly string[];
  readonly port: number;
  /** What a request has to be for, exactly. */
  readonly host: string;
  /** Where a page that connects has to come from, exactly. */
  readonly origin: string;
  /**
   * Whether a page has to be opened from Appliance. Another program on this computer
   * can have been at this address before, and left a page of its own in the browser.
   */
  readonly needsTicket: boolean;
}

/** Where Appliance itself asks, to see that it is its server that answers there. It gets what any unknown path gets. */
export const HERE = '/here';

/** The sign-in returns to an address that is registered letter by letter, with its port, so it is always this one. */
export const PORT = 43105;

export function thisComputer(port: number = PORT): Way {
  const host = `localhost:${port}`;
  return {
    name: 'this computer',
    addresses: ['127.0.0.1', '::1'],
    port,
    host,
    origin: `http://${host}`,
    needsTicket: true,
  };
}
