// Sample documents for the simulator's own site.

export const SAMPLE_TEXT = `MEMORANDUM

To:    Accounts Receivable
From:  Data Processing, Room 214
Date:  14 March 1987
Re:    Month-end statements

The statement run is scheduled for Friday night. Please have all invoices posted to the ledger by 4:00 PM so the batch can start on time. The printer will need a fresh ribbon and two boxes of 9.5 x 11 continuous forms.

Customers with balances over 90 days will receive the yellow reminder insert. A full aging report will be on your desk Monday morning.

  ACCOUNT   NAME                 BALANCE   DAYS
  10-4471   Harlan Supply Co.   1,204.50     34
  10-4502   Midwest Fastener    3,880.00     62
  10-4519   Oakridge Mills        415.75     95
  10-4533   Prairie Electric    2,067.10     12

Thank you for your help.`;

export const IMAGE_CAPTION = `PLATE 4. Evening on the lake.

Printed in graphics mode: the driver samples the picture on the head's own dot grid, corrects for dot gain and dithers it before sending pin columns to the printer.`;

export const CHARSET_TEXT = (() => {
  let s = '';
  for (let c = 32; c < 127; c++) {
    s += String.fromCharCode(c);
    if ((c - 31) % 32 === 0) s += '\n';
  }
  return `CHARACTER SET\n\n${s}\n\nThe quick brown fox jumps over the lazy dog.\nTHE QUICK BROWN FOX JUMPS OVER THE LAZY DOG.\n0123456789 +-*/=<> ()[]{} @#$%&`;
})();
