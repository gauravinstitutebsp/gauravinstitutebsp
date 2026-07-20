# Gaurav Institute storage setup

Enquiries, demo bookings, and website-entry logins are stored in Supabase
through the server-only Vercel API at `api/enquiries.js`.

## One-time setup

1. Create a Supabase project and run `supabase/schema.sql` in its SQL Editor.
2. In Vercel, add each value in `.env.example` as an Environment Variable for
   Production, Preview, and Development. Use the Supabase **service_role** key;
   it must never be exposed in browser code.
3. Deploy the site. The public forms then save records to Supabase and the admin
   CSV button downloads every active record, including Name and Phone.

## Device storage

When a visitor completes the entry gate, the login is immediately saved in that
visitor's browser on that device. The same record is also sent to Supabase so it
is visible in the admin CSV from any authorised device. Browser-only storage
cannot be read from a different phone or computer; the database copy is what
makes central reports possible.

## Test after deployment

1. Open the website in an incognito/private window and complete the entry gate.
2. Submit one inquiry and one demo booking.
3. Sign in at `admin.html`, confirm all three rows appear, and click **Download
   All Records CSV**.
4. Open the CSV in a spreadsheet app and confirm the `Name` and `Phone`
   columns contain all test records.
