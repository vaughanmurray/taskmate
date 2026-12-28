-- Messages between customers and workers, checked before they are stored, and the administrator tools for them.
-- Contact details stay private until the worker accepts the booking. Payments stay on TaskMate at all times.
-- Everything is decided here. The website only shows the answers.

-- ================================================================ records
alter table public.messages
  -- True when contact details were allowed. If the booking is later cancelled the other person can no longer read these.
  add column unlocked boolean not null default false;
create index messages_job_idx on public.messages (job_id, created_at);
create index messages_unread_idx on public.messages (receiver_id) where not is_read;

create table public.moderation_flags (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.profiles(id),
  recipient_id uuid references public.profiles(id),
  job_id uuid references public.jobs(id),
  source text not null check (source in ('message','quote','job','profile','cancellation')),
  body text not null,
  reasons text[] not null,
  -- Blocked text was never delivered. Anything else was delivered and only needs a look.
  blocked boolean not null,
  status text not null default 'open' check (status in ('open','approved','actioned','dismissed')),
  message_id uuid references public.messages(id) on delete set null,
  reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);
create index moderation_flags_sender_idx on public.moderation_flags (sender_id, created_at desc);
create index moderation_flags_open_idx on public.moderation_flags (created_at desc) where status = 'open';

-- One row for every decision. Rows are only ever added.
create table public.moderation_actions (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id),
  flag_id uuid references public.moderation_flags(id),
  action text not null check (action in ('approve','dismiss','warn','restrict','auto_restrict','lift','suspend','restore')),
  note text not null default '',
  until timestamptz,
  -- Empty when TaskMate paused messaging automatically.
  admin_id uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  -- When the member read a warning.
  seen_at timestamptz
);
create index moderation_actions_user_idx on public.moderation_actions (user_id, created_at desc);

create table public.message_restrictions (
  user_id uuid primary key references public.profiles(id),
  until timestamptz not null
);

alter table public.moderation_flags enable row level security;
alter table public.moderation_actions enable row level security;
alter table public.message_restrictions enable row level security;
-- Nobody reads or writes these directly, and nobody reads or writes messages directly either.
revoke all on public.moderation_flags, public.moderation_actions, public.message_restrictions, public.messages from anon, authenticated;
grant select, insert, update on public.moderation_flags, public.moderation_actions, public.message_restrictions, public.messages to service_role;

-- ================================================================ finding contact details and private payments
-- Undoes tricks with look-alike letters, invisible characters, accents and styled digits.
create function private.plain_text(p_text text) returns text
language sql immutable set search_path = '' as $$
  select translate(
    lower(regexp_replace(normalize(regexp_replace(coalesce(p_text, ''),
      '[\u00ad\u034f\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufe0e\ufe0f\u20e3\ufeff]', '', 'g'), NFKD), '[\u0300-\u036f]', '', 'g')),
    'аеорсухіѕјкмтнвԁɡοαεικνρτυχ٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹०१२३४५६७८९’‘',
    'aeopcyxisjkmthbdgoaeiknptux012345678901234567890123456789''''')
$$;

-- Reads text hidden as base64, web codes such as &#64; or %40, and hexadecimal.
create function private.decoded_text(p_text text) returns text
language plpgsql immutable set search_path = '' as $$
declare v text := left(coalesce(p_text, ''), 5000); v_out text := ''; t text; m text[];
begin
  if v ~ '&#x?[0-9a-fA-F]+;|&(commat|period|colon|sol);|%[0-9a-fA-F]{2}' then
    t := replace(replace(replace(replace(v, '&commat;', '@'), '&period;', '.'), '&colon;', ':'), '&sol;', '/');
    for m in select distinct regexp_matches(t, '(&#([0-9]{2,3});)', 'g') loop
      if m[2]::int between 32 and 126 then t := replace(t, m[1], chr(m[2]::int)); end if;
    end loop;
    for m in select distinct regexp_matches(t, '((?:&#x|%)([2-7][0-9a-fA-F]);?)', 'g') loop
      t := replace(t, m[1], chr(get_byte(decode(m[2], 'hex'), 0)));
    end loop;
    v_out := v_out || E'\n' || t;
  end if;
  for m in select regexp_matches(v, '([A-Za-z0-9+/_-]{12,}={0,2})', 'g') limit 8 loop
    begin
      t := translate(rtrim(m[1], '='), '-_', '+/');
      t := convert_from(decode(t || repeat('=', (4 - length(t) % 4) % 4), 'base64'), 'UTF8');
      if t ~ '^[[:print:]\s]+$' then v_out := v_out || E'\n' || t; end if;
    exception when others then null; -- Not base64 after all.
    end;
    begin
      if m[1] ~ '^([2-7][0-9a-fA-F]){6,}$' then v_out := v_out || E'\n' || convert_from(decode(m[1], 'hex'), 'UTF8'); end if;
    exception when others then null;
    end;
  end loop;
  return nullif(v_out, '');
end $$;

-- "oh four one two" and "double five" become digits.
create function private.spoken_digits(p_text text) returns text
language plpgsql immutable set search_path = '' as $$
declare v text := p_text; r record;
begin
  for r in select * from (values
    ('ten','10'),('eleven','11'),('twelve','12'),('thirteen','13'),('fourteen','14'),('fifteen','15'),('sixteen','16'),
    ('seventeen','17'),('eighteen','18'),('nineteen','19'),
    ('zero|oh|o|nil|nought|naught','0'),('one|won','1'),('two|too|to','2'),('three|tree','3'),('four|for|fore','4'),
    ('five','5'),('six','6'),('seven','7'),('eight|ate','8'),('nine','9')) x(w, d) loop
    v := regexp_replace(v, '(?<![a-z])(' || r.w || ')(?![a-z])', r.d, 'g');
  end loop;
  for r in select * from (values ('twenty','2'),('thirty','3'),('fou?rty','4'),('fifty','5'),('sixty','6'),('seventy','7'),
    ('eighty','8'),('ninety','9')) x(w, d) loop
    v := regexp_replace(v, '\m' || r.w || '[\s-]*([1-9])\M', r.d || '\1', 'g');
    v := regexp_replace(v, '\m' || r.w || '\M', r.d || '0', 'g');
  end loop;
  v := regexp_replace(v, '([1-9])\s*hundred(\s+and)?', '\100', 'g');
  v := regexp_replace(v, '\m(double|dbl)\s*([0-9])', '\2\2', 'g');
  v := regexp_replace(v, '\m(triple|tripple|treble)\s*([0-9])', '\2\2\2', 'g');
  -- The letters O, I and L used as digits.
  for i in 1 .. 2 loop
    v := regexp_replace(regexp_replace(v, '([0-9])o|\mo(?=[0-9])', '\10', 'g'), '([0-9])[il]|\m[il](?=[0-9])', '\11', 'g');
  end loop;
  return v;
end $$;

-- Dates, times and prices are not phone numbers, so they are taken out before looking for one.
create function private.without_dates(p_text text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(regexp_replace(regexp_replace(regexp_replace(p_text,
    '\m20[0-9]{2}-[01]?[0-9]-[0-3]?[0-9]\M|\m[0-9]{1,2}\.[0-9]{1,3}\s?(m|mm|cm|kg|l|sqm|metres?)\M', ' zz ', 'g'),
    '\m(0?[1-9]|[12][0-9]|3[01])[/.-](0?[1-9]|1[0-2])[/.-](20[2-9][0-9]|[2-3][0-9])\M(?![\s-]?[0-9]{3})', ' zz ', 'g'),
    '\m([01]?[0-9]|2[0-3])(:[0-5][0-9]\s?([ap]m)?|\.[0-5][0-9]\s?[ap]m)\M(?!\s*[0-9]{3})', ' zz ', 'g'),
    '\$\s?[1-9][0-9]{0,2}(,?[0-9]{3})*(\.[0-9]{1,2})?(?![0-9])', ' zz ', 'g')
$$;

create function private.has_phone(p_text text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  n text := private.without_dates(p_text);
  w text := private.without_dates(private.spoken_digits(p_text));
  s constant text := '[^a-z0-9]{0,4}';                          -- what may sit between two digits
  x constant text := '[^a-z0-9]{0,4}(?:[a-wyz][^a-z0-9]{0,4})?'; -- the same, or one stray letter (not x, as in 600x400)
begin
  return n ~ '(?<![0-9])0[a-z][2-478]([a-z][0-9]){8}'
    or n ~ ('(?<![0-9]|[0-9]\.)0' || x || '[2-478](?:' || x || '[0-9]){8}')
    or n ~ ('(?<![0-9])(?:\+|00)?61' || x || '(?:0' || x || ')?[2-478](?:' || x || '[0-9]){8}')
    or w ~ ('(?<![0-9])0' || s || '[2-478](?:' || s || '[0-9]){8}')
    or w ~ ('(?<![0-9])(?:\+|00)?61' || s || '(?:0' || s || ')?[2-478](?:' || s || '[0-9]){8}')
    or n ~ '(?<![0-9])1[38]00[\s.-]?[0-9]{3}[\s.-]?[0-9]{3}(?![0-9])'
    -- Shorter numbers could be anything, so they need words about calling next to them.
    or (n ~ '\m(call|ring|phone|ph|mobile|mob|landline|text|txt|sms|reach|contact|my number|number is)\M'
      and n !~ '\m(order|reference|ref|model|part|serial|invoice|quote|booking) (number|no|#)'
      and (n ~ '(?<![0-9])4[0-9]{2}[\s.-]*[0-9]{3}[\s.-]*[0-9]{3}(?![0-9])' or n ~ '(?<![0-9])[3-9][0-9]{3}[\s.-]?[0-9]{4}(?![0-9])'
        or w ~ '(?<![0-9])(4[\s.,-]*[0-9]|[3-9])([\s.,-]*[0-9]){7}(?![\s.,-]*[0-9])'))
    or (n ~ 'backward|reverse' and reverse(regexp_replace(n, '[^0-9]+', '', 'g')) ~ '^0[2-478][0-9]{8}');
end $$;

/* Returns {"block": [...], "flag": [...]}. "block" is clear enough to stop. "flag" is delivered and shown to an administrator.
   phone, email, link, social and advertising stop mattering once the booking is accepted. bank and bypass never do. */
create function private.contact_check(p_text text, p_deep boolean default true) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  v text := regexp_replace(private.plain_text(p_text), '(https?://)?(?<![a-z0-9.@-])taskmate-8ege\.netlify\.app(?!\.?[a-z0-9@-])', ' ', 'g');
  apps constant text := '(g\s?mail|hotmail|outlook|whats\s?app|skype|messenger|facetime|telegram|facebook|instagram|google|paypal)';
  t text; j text; js text; k text; b text[] := '{}'; f text[] := '{}'; d text; r jsonb;
begin
  if btrim(v) = '' then return '{"block": [], "flag": []}'; end if;
  -- "w h a t s a p p" becomes one word. Then digits and symbols used as letters are read as letters.
  -- "Set up Gmail on my laptop" is a job, not a contact, so it is only noted.
  t := regexp_replace(v, '\m(set\s?up|setting\s+up|install|installing|fix|help\s+with|log\s?in\s+to|access\s+to)\s+((a|an|my|the|her|his)\s+)?(new\s+)?' || apps || '\M(\s+(account|app))?', ' zz ', 'g');
  if t <> v then f := f || 'social'::text; v := t; end if;
  j := regexp_replace(replace(v, '_', ' '), '\m([a-z0-9])[^a-z0-9]{1,3}(?=[a-z0-9]\M)', '\1', 'g');
  js := regexp_replace(v, '\m([a-z0-9])\s+(?=[a-z0-9]\M)', '\1', 'g');
  k := regexp_replace(concat_ws(E'\n', v, j, translate(j, '013457@$!|', 'oieastasil'), translate(j, '013457@$!|', 'oleastasll')),
    '([a-z])\1{2,}', '\1', 'g');
  k := regexp_replace(k, '\mcash\s*(register|box|drawer|counter|machine)', 'till', 'g');

  if private.has_phone(v) or private.has_phone(j) then b := b || 'phone'::text; end if;

  if v ~ '[a-z0-9._%+-]\s*(@|\(\s*at\s*\)|\[\s*at\s*\]|\{\s*at\s*\}|<\s*at\s*>|\mat\M)\s*[a-z0-9-]+\s*(\.(?!\s)|\.\s?(?=com\M)|\(\s*dot\s*\)|\[\s*dot\s*\]|\mdot\M)\s*(com|net|org|edu|gov|id|asn|biz|au)\M'
    or v ~ '[a-z0-9._%+-]@[a-z0-9-]+\.[a-z]{2,}' or js ~ '[a-z0-9._%+-]\s*@\s*[a-z0-9-]+\s*\.\s*[a-z]{2,}'
    or k ~ '\m(g\s?mail|hot\s?mail|big\s?pond|optus\s?net|proton\s?mail|iinet)(\.?\s?com)?\M'
    or k ~ '\m(live|outlook|yahoo|icloud|me|tpg)\s*(\.|dot)\s*com\M' then b := b || 'email'::text; end if;

  if v ~ 'https?\s*:|\mwww\s*\.|\m[a-z0-9-]{2,}\.(com|net|org|biz)(\.au)?\M|\m[a-z0-9-]{3,}\s*\.\s*com\M|\.\s*com\s*\.\s*au\M|\m(dot|d0t)\s*(com|net|org|au)\M|\mcom\s+au\M|\m[a-z0-9-]{3,}\.(au|io)\M'
    or js ~ '\mwww\s*\.|\m[a-z0-9-]{3,}\s*\.\s*com\M'
    or v ~ '\m[a-z0-9-]+\.(me|ly|co|io|app|link|gl|gg|cc|tv|page|site|online|shop|store|info|website|au)/[a-z0-9]' then b := b || 'link'::text;
  elsif v ~ '\m[a-z0-9-]{3,}\.(site|online|shop|store|info|website|net\.au)\M' then f := f || 'link'::text; end if;

  if k ~ '\mwh?at''?s[\s._-]*ap+\M|\mwh?ats+ap|\mtelegram\M|\mviber\M|\mwe\s?chat\M|\msnap\s?chat\M|\mimessage\M|\mfacetime\M|\mskype\M|\msignal app\M|\mon signal\M'
    or k ~ '\m(dm|pm|snap)\s+(me|us)\M|\m(on|my)\s+(snap|insta)\M(?!\s+(lock|fit|on))'
    or v ~ '(^|[\s(:])@[a-z][a-z0-9_.]{2,}'
    or k ~ '\m(insta|instagram|fb|facebook|ig|tik\s?tok|messenger)\s*[:=]\s*\S'
    or k ~ '\m(add|find|message|msg|dm|pm|search|follow|contact|text|reach|look|talk|chat|hit)\M(\W+\w+){0,4}?\W+(facebook|face\s?book|fb|instagram|insta|tik\s?tok|linked\s?in|messenger)\M(?!\s*market)'
    or k ~ '\m(my|our|your)\W+(\w+\W+){0,2}?(facebook|face\s?book|fb|instagram|insta|tik\s?tok|linked\s?in|messenger)\M(?!\s*market)' then b := b || 'social'::text; end if;

  if v ~ '\m(visit|check\s+out|see|go\s+to|look\s+at|through|via|on)\s+(my|our)\s+(web\s?site|web\s?page)\M'
    or v ~ '\mgoogle\s+(me|us|my|our)\M|\mlook\s+(me|us|(my|our)\s+\w+)\s+up\M|\msearch\s+((for\s+)?(my|our)\s+(business|company|page)|us|me)\M|\m(find|look)\s+(me|us)\s+(up\s+)?online\M'
    or v ~ '\m(my|our|the)\s+(business|company)\s+(name\s+is\M|is\s+(called|named)\M)|\mtrading\s+as\M|\mwe(''re|\s+are)\s+called\M'
    or v ~ '\mabn\M[^0-9]{0,12}([0-9][^a-z0-9]?){11}' then b := b || 'advertising'::text;
  elsif v ~ '^google\s+\w+\s+\w+|\m(i\s+am|i''?m|we\s+are)\s+(the\s+)?(owner|director|boss)\s+(of|at)\M|\mpty\.?\s+ltd\M|\m(my|our)\s+(web\s?site|business\s+card)\M' then f := f || 'advertising'::text; end if;

  if k ~ '\mb\.?s\.?b\.?\M|\mpay[\s_-]?id\M|\mosko\M|\mbeem(\s?it)?\M|\mpay\s?pal\M|\mcash\s?app\M|\mvenmo\M|\mrevolut\M|\mwestern\s+union\M|\mbit\s?coin\M|\mcrypto(currency)?\M'
    or k ~ '\mbank\s+(transfer|details|account|deposit)|\mdirect\s+deposit\M|\meft\M|\m(my|our|your)\s+account\s+(number|details)'
    or k ~ '\mtransfer\s+((me|us)\s+)?(it|the\s+money|money|funds|the\s+funds|the\s+payment|payment)\M' then b := b || 'bank'::text; end if;

  if k ~ '\mcash\s*(in\s*hand|jobs?|only|deal|price|discount|payment|preferred|up\s?front|is\s+(fine|ok|okay|good|best)|on\s+(the\s+day|completion|finish|delivery)|direct|works)\M'
    or k ~ '\m(for|take|takes|accept|prefer|want|got)\s+cash\M|\mcash\s*\?'
    or k ~ '\m(pay|pays|paid|paying|payment|settle|deal|book|hire)\M(\W+\w+){0,5}?\W+(cash|privately|off\s?line|off\s+the\s+books|under\s+the\s+table|outside\s+(of\s+)?(this|the\s+(app|platform|web\s?site)|taskmate|here))\M'
    or k ~ '\m(pay|pays|paid|paying|payment)\M(\W+\w+){0,5}?\W+(direct|directly)\M'
    or k ~ '\m(settle|deal|book|hire|contact)\M(\W+\w+){0,4}?\W+(direct|directly)\M(?!\s+(after|before|into|in|onto|from|under|over|behind|next\s+to|below|above|outside|at|through))'
    or k ~ '\m(take|do|book|arrange|sort|deal|pay|move|go|talk|chat|organi[sz]e)\M(\W+\w+){0,4}?\W+(off|outside(\s+of)?|around)\s+(the\s+|this\s+)?platform\M'
    or k ~ '\m(don''?t|do\s+not|never)\s+(\w+\s+)?(book|pay)\s+(\w+\s+)?(through|via|on|with|using)\s+(the\s+|this\s+)?(app|task\s?mate|platform|web\s?site)\M'
    or k ~ '\m(do|did|work|arrange|sort|organi[sz]e)\M(\W+\w+){0,4}?\W+(privately|off\s+the\s+books|under\s+the\s+table|for\s+cash|cash)\M'
    or k ~ '\m(take|move|do|keep)\s+(this|it)\s+off\s?line\M|\mcashies?\M|[0-9]\s*(dollars\s+|bucks\s+)?(in\s+)?cash\M|\m(go|going|come|deal)\s+direct(\s+(with|to)\s+(me|us))?\M(?!\s+(to|from|through|into))'
    or k ~ '\m(bypass|avoid|dodge|ditch|forget|skip|get\s+(around|off)|go\s+around|cut\s+out|leave|keep)\s+(using\s+)?(this|the)?\s*(app|(web\s?)?site|platform|task\s?mate)\M(\s+out)?(?!\s+(clean|tidy|clear|safe|secure|by|at|as|gate|dry|open|updated))'
    or k ~ '\m(why|don''?t|no\s+need\s+to|without|rather\s+not|stop)\s+(pay|paying)\s+(the|a|any|their|that)?\s*([0-9]+\s*%\s*)?(booking\s+|service\s+|platform\s+)?(fees?|commission)\M|\mno\s+(booking\s+)?fees?\s+if\M'
    or k ~ '\mprivate\s+(deal|job|payment|arrangement|cash)\M|\m(pay|deal)\s+(me|you|us|him|her|them)?\s*private\M'
    or k ~ '\m(off|outside(\s+of)?|without|around|bypass\w*|avoid\w*|skip\w*|dodg\w*|instead\s+of|away\s+from|not\s+(through|via|use|using))\s+(using\s+|paying\s+|going\s+through\s+)?(the\s+|this\s+|their\s+|any\s+)?(app|web\s?site|task\s?mate|(booking\s+|task\s?mate\s+|service\s+|platform\s+|app\s+)?(fees?|commission))\M'
    or k ~ '\m(save|saves|saving|beat|lose|losing|cut\s+out)\s+(you\s+|us\s+|me\s+|both\s+)?(on\s+)?(the\s+|their\s+)?([0-9]+\s*%\s*)?(booking\s+|task\s?mate\s+|platform\s+|app\s+)?(fees?|commission|middle\s?man|task\s?mate)\M'
    or k ~ '\mcancel\w*\M(\W+\w+){0,14}?\W+(cash|direct|directly|privately|cheaper|off\s+(here|the\s+app|task\s?mate)|outside\s+(the\s+app|task\s?mate|here))\M'
    or k ~ '\m(cheaper|discount|less|better\s+price)\M(\W+\w+){0,5}?\W+(cash|direct|directly|privately|off\s+(here|the\s+app|task\s?mate))\M'
    or k ~ '\m(don''?t|do\s+not|no)\s+need\s+((for|to\s+(use|go\s+through|book\s+through))\s+)?(the\s+|this\s+)?(app|task\s?mate|web\s?site|platform)\M' then b := b || 'bypass'::text;
  elsif k ~ '\mcancel\w*\M(\W+\w+){0,8}?\W+(come\s+anyway|anyway|half\s+price|still\s+(do|come|get)|call\s+me|cheaper|yourself|between\s+us)\M'
    or k ~ '\m(commission|fees?)\M(\W+\w+){0,8}?\W+(another|other|different)\s+way\M'
    or k ~ '\m(just|only)\s+between\s+us\M|\m(give|hand|pay)\s+me\s+(the\s+money|in\s+person|yourself|when\s+i\s+(arrive|get\s+there|finish))\M' then f := f || 'bypass'::text; end if;

  -- Asking for details shares nothing by itself, so the message is delivered and an administrator can look.
  if not b && array['phone','email','social'] and (
      v ~ '\m(your|ur)\s+(best\s+)?(contact\s+)?(phone|mobile|mob|number|email|e-mail|contact\s+details)\M' and v ~ '\m(what|whats|what''s|send|give|share|text|drop|get|have)\M'
      or v ~ '\m(email|text|message|contact|call|ring|phone)\s+(me|us)\s+(on|at|direct|directly)\M'
      or v ~ '\m(give|send|leave|tell|show)\s+you\s+my\s+(details|number|card|phone|mobile|email|contact)\M'
      or v ~ '\mmy\s+(phone|mobile|number|email)\s+is\M') then f := f || 'asks_contact'::text; end if;

  if p_deep then
    d := private.decoded_text(p_text);
    if d is not null then
      r := private.contact_check(d, false);
      select b || coalesce(array_agg(x), '{}') into b from jsonb_array_elements_text(r->'block') x where x <> all (b);
      if jsonb_array_length(r->'block') > 0 then b := b || 'hidden'::text; end if;
    end if;
  end if;
  return jsonb_build_object('block', to_jsonb(b), 'flag', to_jsonb(f));
end $$;

create function private.reason_words(p_reasons text[]) returns text
language sql immutable set search_path = '' as $$
  select string_agg(w, ', ' order by o) from (values
    (1,'phone','a phone number'),(2,'email','an email address'),(3,'link','a website link'),(4,'social','a social media or messaging app contact'),
    (5,'advertising','business advertising'),(6,'bank','bank or payment details'),(7,'bypass','paying or booking outside TaskMate'),
    (8,'hidden','hidden contact details')) x(o, r, w) where r = any (p_reasons)
$$;

create function private.moderation_warning(p_reasons text[], p_unlocked boolean default false) returns text
language sql immutable set search_path = '' as $$
  select case when p_unlocked
    then 'For everyone''s protection, TaskMate requires payments and bookings to remain on the platform. Please pay and get paid through TaskMate.'
    else 'For everyone''s protection, TaskMate requires communication and bookings to remain on the platform. Contact details can be exchanged once your job has been officially assigned.' end
    || ' This looks like it includes ' || private.reason_words(p_reasons) || '. Please change it and send it again.'
$$;

-- An administrator already said this exact text from this person is fine.
create function private.is_approved(p_user uuid, p_text text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.moderation_flags where sender_id = p_user and status = 'approved' and blocked
    and body = p_text and reviewed_at > now() - interval '30 days')
$$;

-- What must be stopped in this text. Empty when it can go through.
create function private.must_block(p_user uuid, p_text text, p_unlocked boolean default false) returns text[]
language plpgsql stable security definer set search_path = '' as $$
declare v text[];
begin
  select coalesce(array_agg(x), '{}') into v from jsonb_array_elements_text(private.contact_check(p_text)->'block') x
    where not p_unlocked or x in ('bank','bypass');
  if cardinality(v) > 0 and private.is_approved(p_user, p_text) then return '{}'; end if;
  return v;
end $$;

-- ================================================================ who may contact whom
-- Assigned means the customer chose this worker AND the worker accepted. Workers cannot set this themselves:
-- a booking only exists after the customer accepts a quote.
create function private.is_assigned(p_job uuid, p_worker uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.bookings where job_id = p_job and worker_id = p_worker
    and stage in ('confirmed','in_progress','awaiting_confirmation','completed','disputed'))
$$;

-- Why this customer and worker cannot write to each other about this job. Empty when they can.
create function private.chat_closed(p_job uuid, p_worker uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when j.id is null then 'This conversation is not available.'
    when not private.is_active(j.customer_id) or not private.is_active(p_worker) then 'This member is not available at the moment.'
    when private.is_assigned(p_job, p_worker) then null
    when exists (select 1 from public.bookings where job_id = p_job and worker_id = p_worker and stage = 'pending') then null
    when j.status = 'open' then null
    when j.status = 'cancelled' then 'This job was cancelled, so this conversation is closed.'
    else 'This job was given to another worker, so this conversation is closed.' end
  from (select 1) one left join public.jobs j on j.id = p_job
$$;

-- Records blocked text, and pauses messaging after five blocked attempts in a day.
create function private.record_block(p_user uuid, p_recipient uuid, p_job uuid, p_source text, p_text text, p_reasons text[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_flag uuid; v_count integer; v_until timestamptz;
begin
  insert into public.moderation_flags (sender_id, recipient_id, job_id, source, body, reasons, blocked)
    values (p_user, p_recipient, p_job, p_source, left(p_text, 5000), p_reasons, true) returning id into v_flag;
  select count(*) into v_count from public.moderation_flags where sender_id = p_user and blocked
    and status not in ('approved','dismissed') and created_at > now() - interval '24 hours'
    and created_at > coalesce((select max(created_at) from public.moderation_actions where user_id = p_user and action in ('lift','auto_restrict')), '-infinity');
  if v_count >= 5 then
    v_until := now() + interval '24 hours';
    insert into public.message_restrictions (user_id, until) values (p_user, v_until)
      on conflict (user_id) do update set until = greatest(message_restrictions.until, excluded.until) returning until into v_until;
    insert into public.moderation_actions (user_id, flag_id, action, note, until)
      values (p_user, v_flag, 'auto_restrict', 'Five blocked attempts in 24 hours', v_until);
  end if;
  return jsonb_build_object('attempts_left', greatest(0, 5 - v_count), 'paused_until', v_until);
end $$;

-- ================================================================ messages
create function public.send_message(p_job uuid, p_text text, p_worker uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := private.require_user(); j public.jobs; v_worker uuid; v_to uuid; v_text text := btrim(coalesce(p_text, ''));
  v_open boolean; v_why text; v_until timestamptz; v_block text[]; v_flag text[]; v_recent text; v_digits text; v_id uuid;
begin
  -- One message at a time for each person, so sending many at once cannot get around the limits.
  perform pg_advisory_xact_lock(hashtextextended('send_message:' || uid, 0));
  if char_length(v_text) not between 1 and 2000 then raise exception 'Write a message of up to 2,000 characters.'; end if;
  select * into j from public.jobs where id = p_job;
  if not found then raise exception 'This conversation is not available.'; end if;
  if j.customer_id = uid then
    v_worker := p_worker; v_to := p_worker;
    -- A customer answers workers who quoted, asked something, or were booked. They cannot write to anyone else.
    if v_worker is null or v_worker = uid or not exists (
      select 1 from public.quotes where job_id = p_job and worker_id = v_worker
      union all select 1 from public.messages where job_id = p_job and sender_id = v_worker
      union all select 1 from public.bookings where job_id = p_job and worker_id = v_worker) then
      raise exception 'This conversation is not available.';
    end if;
  else
    v_worker := uid; v_to := j.customer_id;
    if not exists (select 1 from public.profiles where id = uid and role in ('worker','both')) then
      raise exception 'Activate worker access to ask about this job.';
    end if;
  end if;
  v_why := private.chat_closed(p_job, v_worker);
  if v_why is not null then raise exception '%', v_why; end if;

  select until into v_until from public.message_restrictions where user_id = uid and until > now();
  if found then return jsonb_build_object('status', 'paused', 'until', v_until); end if;
  if (select count(*) from public.messages where sender_id = uid and created_at > now() - interval '1 minute') >= 15 then
    raise exception 'You are sending messages very quickly. Please wait a minute.';
  end if;

  v_open := private.is_assigned(p_job, v_worker);
  v_block := private.must_block(uid, v_text, v_open);
  if not v_open and not v_block && array['phone','email'] and not private.is_approved(uid, v_text) then
    -- A number or address split over several messages is read as one.
    select string_agg(message_text, ' ' order by created_at),
      -- Digits between other words, one short message at a time. It could be chance, so it is only noted.
      string_agg(case when char_length(message_text) <= 40 then regexp_replace(message_text, '[^0-9]', '', 'g') else 'z' end, '' order by created_at)
      into v_recent, v_digits from (
      select message_text, created_at from public.messages where job_id = p_job and sender_id = uid and receiver_id = v_to
        and created_at > now() - interval '24 hours' order by created_at desc limit 11) x;
    if v_recent is not null then
      select v_block || coalesce(array_agg(x), '{}') into v_block
        from jsonb_array_elements_text(private.contact_check(v_recent || ' ' || v_text)->'block') x
        where x in ('phone','email') and x not in (select jsonb_array_elements_text(private.contact_check(v_recent)->'block'));
    end if;
  end if;
  if cardinality(v_block) > 0 then
    return jsonb_build_object('status', 'blocked', 'reasons', v_block, 'warning', private.moderation_warning(v_block, v_open))
      || private.record_block(uid, v_to, p_job, 'message', v_text, v_block);
  end if;

  insert into public.messages (job_id, booking_id, sender_id, receiver_id, message_text, unlocked, is_read)
    values (p_job, (select id from public.bookings where job_id = p_job and worker_id = v_worker order by created_at desc limit 1),
      uid, v_to, v_text, v_open, false) returning id into v_id;
  if not v_open and not private.is_approved(uid, v_text) then
    select coalesce(array_agg(x), '{}') into v_flag from jsonb_array_elements_text(private.contact_check(v_text)->'flag') x;
    if v_text ~ '[0-9]' and v_digits || regexp_replace(v_text, '[^0-9]', '', 'g') ~ '(^|z)[0-9]*0[2-478][0-9]{8}$'
      and v_digits ~ '[0-9]' then v_flag := v_flag || 'phone'::text; end if;
    if cardinality(v_flag) > 0 then
      insert into public.moderation_flags (sender_id, recipient_id, job_id, source, body, reasons, blocked, message_id)
        values (uid, v_to, p_job, 'message', v_text, v_flag, false, v_id);
    end if;
  end if;
  return jsonb_build_object('status', 'sent', 'id', v_id);
end $$;

create function public.conversation(p_job uuid, p_worker uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); j public.jobs; v_worker uuid; v_other uuid; v_open boolean; v_why text;
begin
  select * into j from public.jobs where id = p_job;
  v_worker := case when j.customer_id = uid then p_worker else uid end;
  v_other := case when j.customer_id = uid then p_worker else j.customer_id end;
  if j.id is null or v_worker is null
    -- The same people who may write may read: the customer with workers who came to them, and a worker about a job they can open.
    or (j.customer_id = uid and not exists (select 1 from public.quotes where job_id = p_job and worker_id = p_worker
      union all select 1 from public.messages where job_id = p_job and sender_id = p_worker
      union all select 1 from public.bookings where job_id = p_job and worker_id = p_worker))
    or (j.customer_id <> uid and not private.can_see_job(p_job::text)
      and not exists (select 1 from public.messages where job_id = p_job and uid in (sender_id, receiver_id))
      and not exists (select 1 from public.bookings where job_id = p_job and worker_id = uid)) then
    raise exception 'This conversation is not available.';
  end if;
  v_open := private.is_assigned(p_job, v_worker);
  v_why := private.chat_closed(p_job, v_worker);
  update public.messages set is_read = true where job_id = p_job and receiver_id = uid and sender_id = v_other and not is_read;
  return jsonb_build_object('job_id', j.id, 'title', j.title, 'worker_id', v_worker,
    'role', case when j.customer_id = uid then 'customer' else 'worker' end,
    'other_name', (select private.public_name(display_name) from public.profiles where id = v_other),
    'unlocked', v_open, 'closed', v_why,
    'paused_until', (select until from public.message_restrictions where user_id = uid and until > now()),
    -- Contact details leave the database only for the assigned worker and this customer.
    'contact', case when v_open then (select jsonb_strip_nulls(jsonb_build_object('phone', p.phone,
      'business_name', case when p.id = v_worker then p.business_name end)) from public.profiles p where p.id = v_other) end,
    'messages', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'mine', m.sender_id = uid, 'at', m.created_at,
        'text', case when m.sender_id = uid or v_open or not m.unlocked then m.message_text end) order by m.created_at, m.id), '[]')
      from (select * from public.messages where job_id = p_job and least(sender_id, receiver_id) = least(uid, v_other)
        and greatest(sender_id, receiver_id) = greatest(uid, v_other) order by created_at desc limit 300) m));
end $$;

create function public.my_conversations() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('job_id', c.job_id, 'title', j.title, 'worker_id', c.worker_id,
      'role', case when j.customer_id = uid then 'customer' else 'worker' end,
      'other_name', private.public_name(o.display_name), 'unread', c.unread, 'at', c.at, 'unlocked', c.open,
      'last', case when c.last_sender = uid or c.open or not c.last_unlocked then left(c.last_text, 140) end,
      'last_mine', c.last_sender = uid) order by c.at desc), '[]')
    from (
      select m.job_id, x.other, x.worker_id, private.is_assigned(m.job_id, x.worker_id) as open,
        count(*) filter (where m.receiver_id = uid and not m.is_read) as unread, max(m.created_at) as at,
        (array_agg(m.message_text order by m.created_at desc, m.id desc))[1] as last_text,
        (array_agg(m.sender_id order by m.created_at desc, m.id desc))[1] as last_sender,
        (array_agg(m.unlocked order by m.created_at desc, m.id desc))[1] as last_unlocked
      from public.messages m join public.jobs jj on jj.id = m.job_id
      cross join lateral (select case when m.sender_id = uid then m.receiver_id else m.sender_id end as other,
        case when jj.customer_id = m.sender_id then m.receiver_id else m.sender_id end as worker_id) x
      where uid in (m.sender_id, m.receiver_id)
      group by m.job_id, x.other, x.worker_id) c
    join public.jobs j on j.id = c.job_id join public.profiles o on o.id = c.other);
end $$;

-- Shown on every page: unread messages, warnings not yet read, and any pause on messaging. Works for suspended members too.
create function public.my_notices() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'unread_customer', (select count(*) from public.messages m join public.jobs j on j.id = m.job_id
      where m.receiver_id = auth.uid() and not m.is_read and j.customer_id = auth.uid()),
    'unread_worker', (select count(*) from public.messages m join public.jobs j on j.id = m.job_id
      where m.receiver_id = auth.uid() and not m.is_read and j.customer_id <> auth.uid()),
    'suspended', exists (select 1 from public.profiles where id = auth.uid() and suspended_at is not null),
    'paused_until', (select until from public.message_restrictions where user_id = auth.uid() and until > now()),
    'warnings', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'note', note, 'at', created_at) order by id), '[]')
      from public.moderation_actions where user_id = auth.uid() and action = 'warn' and seen_at is null))
$$;

create function public.read_warning(p_id bigint) returns void
language sql security definer set search_path = '' as $$
  update public.moderation_actions set seen_at = now() where id = p_id and user_id = auth.uid() and action = 'warn' and seen_at is null
$$;

-- ================================================================ quotes, jobs and profiles follow the same rules
-- The website uses this so a blocked quote is recorded. submit_quote refuses the same text.
create function public.send_quote(p_job uuid, p_amount_cents integer, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); v_text text := btrim(coalesce(p_message, '')); v_block text[]; v_flag text[]; v_id uuid; v_customer uuid;
begin
  v_block := private.must_block(uid, v_text);
  select customer_id into v_customer from public.jobs where id = p_job and status = 'open';
  if cardinality(v_block) > 0 and v_customer is not null then
    return jsonb_build_object('status', 'blocked', 'reasons', v_block, 'warning', private.moderation_warning(v_block))
      || private.record_block(uid, v_customer, p_job, 'quote', v_text, v_block);
  end if;
  v_id := public.submit_quote(p_job, p_amount_cents, p_message);
  select coalesce(array_agg(x), '{}') into v_flag from jsonb_array_elements_text(private.contact_check(v_text)->'flag') x;
  if cardinality(v_flag) > 0 and not private.is_approved(uid, v_text) then
    insert into public.moderation_flags (sender_id, recipient_id, job_id, source, body, reasons, blocked)
      values (uid, v_customer, p_job, 'quote', v_text, v_flag, false);
  end if;
  return jsonb_build_object('status', 'sent', 'id', v_id);
end $$;

-- The website asks this before saving a job or profile, so attempts are recorded. The trigger below refuses the text either way.
create function public.check_public_text(p_source text, p_fields text[], p_job uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); v_text text; v_block text[]; v_all text[] := '{}'; r jsonb := '{}';
begin
  if p_source not in ('job','profile') or cardinality(p_fields) > 12 then raise exception 'Not allowed.'; end if;
  foreach v_text in array coalesce(p_fields, '{}') loop
    if char_length(v_text) > 5000 then raise exception 'That text is too long.'; end if;
    v_block := private.must_block(uid, v_text);
    if cardinality(v_block) > 0 then
      r := private.record_block(uid, null, (select id from public.jobs where id = p_job and customer_id = uid), p_source, v_text, v_block);
      v_all := v_all || v_block;
    end if;
  end loop;
  if cardinality(v_all) = 0 then return '{"status": "ok"}'; end if;
  return r || jsonb_build_object('status', 'blocked', 'warning', private.moderation_warning(v_all));
end $$;

create or replace function private.keep_private_details_out() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb := to_jsonb(new);
  v_name text; v_text text; v_owner uuid := (to_jsonb(new)->>tg_argv[0])::uuid; w text[]; v_block text[];
begin
  if tg_table_name = 'profiles' then
    if cardinality(private.must_block(v_owner, r->>'display_name')) > 0 then
      -- A name is shown to other people. Sign up must not fail, so there a plain name is used for its owner to change.
      if tg_op = 'UPDATE' then raise exception 'Please enter your own name, without contact details or advertising.'; end if;
      new.display_name := 'TaskMate member'; r := to_jsonb(new);
    end if;
    -- Photo addresses are public. The website always gives photos random names.
    if exists (select 1 from unnest(new.portfolio_paths || new.avatar_path) x where x !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|jpeg|png|webp)$') then
      raise exception 'That photo could not be added. Please upload it again.';
    end if;
  end if;
  -- The first argument is the column holding the writer's account. The others are the text columns to check.
  -- This runs before the access rules, so it only ever looks up the name of the person who is logged in.
  -- Otherwise someone could put another account's number here and use the answer to test guesses of that person's surname.
  v_name := case when tg_table_name = 'profiles' then r->>'display_name'
    else (select p.display_name from public.profiles p where p.id = v_owner and p.id = auth.uid()) end;
  w := string_to_array(btrim(lower(regexp_replace(v_name, '[^[:alnum:]]+', ' ', 'g'))), ' ');
  for i in 1 .. tg_nargs - 1 loop
    v_text := r->>tg_argv[i];
    -- Nobody but the assigned customer and administrators can see a business name, so it may be a real business name.
    if tg_argv[i] <> 'business_name' and v_text is not null then
      v_block := private.must_block(v_owner, v_text);
      if cardinality(v_block) > 0 then raise exception '%', private.moderation_warning(v_block); end if;
    end if;
    v_text := ' ' || lower(regexp_replace(v_text, '[^[:alnum:]]+', ' ', 'g')) || ' ';
    if tg_argv[i] <> 'business_name' and cardinality(w) > 1 and v_name <> 'TaskMate member'
      and (strpos(v_text, ' ' || array_to_string(w, ' ') || ' ') > 0
        or strpos(v_text, ' ' || w[1] || ' ' || w[cardinality(w)] || ' ') > 0
        or strpos(v_text, ' ' || w[cardinality(w)] || ' ' || w[1] || ' ') > 0) then
      raise exception 'Please take out your full name. Other people should see only your first name and the first letter of your surname.';
    end if;
  end loop;
  return new;
end $$;

-- The suburb and photo names on a profile are public too, so they are checked as well.
create or replace trigger keep_private_details_out before insert or update of display_name, headline, bio, business_name, skills, service_areas, suburb, avatar_path, portfolio_paths on public.profiles
  for each row execute function private.keep_private_details_out('id', 'headline', 'bio', 'business_name', 'skills', 'service_areas', 'suburb');

-- Jobs are in Queensland only for now.
create function private.queensland_only() returns trigger
language plpgsql set search_path = '' as $$
begin
  if coalesce(new.state, 'QLD') <> 'QLD' or lower(btrim(new.suburb)) ~ '^(sydney|melbourne|perth|adelaide|hobart|darwin|canberra)( cbd)?$' then
    raise exception 'TaskMate is open in Queensland only at the moment. Please enter a Queensland suburb.';
  end if;
  new.state := 'QLD';
  return new;
end $$;
create trigger queensland_only before insert or update of suburb, state on public.jobs
  for each row execute function private.queensland_only();

-- A business name and website would let customers go around TaskMate, so public profiles no longer carry them.
create or replace function private.worker_card(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  -- Public details only: no full name, business name, website, phone, ABN, email or earnings.
  select jsonb_build_object(
    'id', p.id, 'name', private.public_name(p.display_name), 'suburb', p.suburb, 'state', p.state, 'bio', p.bio,
    'skills', p.skills, 'service_areas', p.service_areas, 'headline', p.headline, 'avatar_path', p.avatar_path,
    'professional', pro.v,
    'portfolio_paths', case when pro.v then p.portfolio_paths else p.portfolio_paths[1:4] end,
    'tier', t.name, 'tier_rank', t.rank,
    'rating', (select round(avg(r.rating), 1) from public.reviews r where r.reviewee_id = p.id),
    'review_count', (select count(*) from public.reviews r where r.reviewee_id = p.id),
    'completed_jobs', (select count(*) from public.bookings b where b.worker_id = p.id and b.outcome = 'completed'))
  from public.profiles p
  cross join lateral (select private.is_professional(p.id) as v) pro
  left join public.worker_tiers wt on wt.worker_id = p.id
  join public.achievement_tiers t on t.rank = coalesce(wt.tier_rank, 1)
  where p.id = p_worker
$$;

-- Same as before, plus the worker's business name for their assigned customer. A cancellation note is shown only to whoever wrote it.
create or replace function public.my_bookings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'job_id', b.job_id, 'title', j.title, 'suburb', j.suburb, 'description', j.description,
      'role', case when b.worker_id = uid then 'worker' else 'customer' end,
      'stage', b.stage, 'amount_cents', b.agreed_amount_cents, 'date', b.booking_date, 'created_at', b.created_at,
      'completed_at', b.completed_at, 'cancelled_by', b.cancelled_by,
      'cancel_reason', case when b.cancelled_by = case when b.worker_id = uid then 'worker' else 'customer' end then b.cancel_reason end,
      'worker_id', b.worker_id, 'other_name', private.public_name(o.display_name),
      -- Phone numbers are shared only once the worker has accepted.
      'other_phone', case when b.stage not in ('pending','cancelled') then o.phone end,
      'other_business', case when b.stage not in ('pending','cancelled') and b.customer_id = uid then o.business_name end,
      'reviewed', exists (select 1 from public.reviews r where r.job_id = b.job_id),
      'worker_can_be_paid', exists (select 1 from public.stripe_accounts a, public.platform_settings c
        where a.worker_id = b.worker_id and a.payouts_enabled and a.livemode = c.stripe_livemode),
      'payment', case when p.id is not null then jsonb_build_object('status', p.status, 'paid_at', p.paid_at,
          'refund_status', p.refund_status, 'refunded_cents', p.refunded_cents, 'failure_reason', p.failure_reason)
        || case when b.worker_id = uid then jsonb_build_object('commission_rate_bps', p.commission_rate_bps,
          'commission_cents', p.commission_cents, 'gst_cents', p.gst_cents, 'net_cents', p.worker_payout_cents,
          'sent_cents', p.worker_sent_cents, 'transfer_id', p.stripe_transfer_id, 'card_dispute', p.charge_disputed,
          'payout', (select jsonb_build_object('id', o2.id, 'status', o2.status, 'arrival_date', o2.arrival_date)
            from public.worker_transfers t join public.worker_payouts o2 on o2.id = t.payout_id
            where t.payment_id = p.id and t.kind = 'sent' order by t.created_at desc limit 1))
        else jsonb_build_object('receipt_url', p.receipt_url, 'reference', p.stripe_payment_intent_id,
          'booking_fee_refunded_cents', p.booking_fee_refunded_cents) end end)
      -- The booking fee is between TaskMate and the customer.
      || case when b.worker_id = uid then '{}' else jsonb_build_object('booking_fee_cents', b.booking_fee_cents,
        'total_cents', b.agreed_amount_cents + b.booking_fee_cents) end
      order by b.created_at desc), '[]')
    from public.bookings b join public.jobs j on j.id = b.job_id
    join public.profiles o on o.id = case when b.worker_id = uid then b.customer_id else b.worker_id end
    left join public.payments p on p.booking_id = b.id
    where uid in (b.customer_id, b.worker_id));
end $$;

-- Cancelling after contact details were shared can mean the job is moving off TaskMate, so an administrator sees it.
create function private.note_cancellation() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.stage = 'cancelled' and old.stage in ('confirmed','in_progress') and new.cancelled_by in ('worker','customer') then
    insert into public.moderation_flags (sender_id, recipient_id, job_id, source, body, reasons, blocked)
      values (case when new.cancelled_by = 'worker' then new.worker_id else new.customer_id end,
        case when new.cancelled_by = 'worker' then new.customer_id else new.worker_id end,
        new.job_id, 'cancellation', coalesce(new.cancel_reason, 'No reason given'),
        array['cancelled_after_contact'], false);
  end if;
  return null;
end $$;
create trigger note_cancellation after update of stage on public.bookings
  for each row execute function private.note_cancellation();

-- ================================================================ administrators
create function public.admin_moderation(p_view text default 'open', p_search text default '') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s text := '%' || coalesce(p_search, '') || '%'; r jsonb;
begin
  perform private.require_admin();
  if p_view in ('open','all') then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select f.id, f.sender_id, sp.display_name as sender, su.email as sender_email,
        case when f.sender_id = j.customer_id then 'customer' when j.id is not null then 'worker' end as sender_role,
        f.recipient_id, rp.display_name as recipient, f.job_id, j.title as job, f.source, f.body, f.reasons, f.blocked, f.status,
        f.created_at, f.reviewed_at, ap.display_name as reviewed_by, sp.suspended_at is not null as suspended,
        (select until from public.message_restrictions m where m.user_id = f.sender_id and m.until > now()) as paused_until,
        (select count(*) from public.moderation_actions a where a.user_id = f.sender_id and a.action = 'warn') as warnings,
        (select count(*) from public.moderation_flags o where o.sender_id = f.sender_id and o.blocked
          and o.status not in ('approved','dismissed') and o.created_at > now() - interval '30 days') as blocked_30d,
        (select jsonb_agg(jsonb_build_object('action', a.action, 'note', a.note, 'at', a.created_at, 'admin', d.display_name) order by a.id)
          from public.moderation_actions a left join public.profiles d on d.id = a.admin_id where a.flag_id = f.id) as actions
      from public.moderation_flags f join public.profiles sp on sp.id = f.sender_id join auth.users su on su.id = f.sender_id
      left join public.profiles rp on rp.id = f.recipient_id left join public.jobs j on j.id = f.job_id
      left join public.profiles ap on ap.id = f.reviewed_by
      where (p_view = 'all' or f.status = 'open') and concat_ws(' ', sp.display_name, su.email, rp.display_name, j.title, f.job_id, f.body) ilike s
      order by f.created_at desc limit 200) x;
  elsif p_view = 'people' then
    -- Anyone who keeps being blocked, was warned, or is paused or suspended.
    select jsonb_agg(x order by x.blocked_30d desc, x.warnings desc) into r from (
      select p.id, p.display_name, u.email, p.suspended_at is not null as suspended, c.*,
        (select until from public.message_restrictions m where m.user_id = p.id and m.until > now()) as paused_until,
        c.blocked_30d >= 3 or c.warnings >= 2 or c.payment_attempts >= 2 as repeat_offender
      from public.profiles p join auth.users u on u.id = p.id
      cross join lateral (select
        (select count(*) from public.moderation_actions a where a.user_id = p.id and a.action = 'warn') as warnings,
        count(*) filter (where f.blocked and f.created_at > now() - interval '30 days') as blocked_30d,
        count(*) filter (where f.reasons && array['bank','bypass']) as payment_attempts,
        count(*) filter (where f.source = 'cancellation') as cancelled_after_contact, max(f.created_at) as last_at
        from public.moderation_flags f where f.sender_id = p.id and f.status not in ('approved','dismissed')) c
      where (c.last_at is not null or c.warnings > 0) and concat_ws(' ', p.display_name, u.email) ilike s limit 200) x;
  elsif p_view = 'history' then
    select jsonb_agg(x order by x.id desc) into r from (
      select a.id, a.action, a.note, a.until, a.created_at, a.seen_at, p.display_name as member, d.display_name as admin, f.job_id, f.reasons
      from public.moderation_actions a join public.profiles p on p.id = a.user_id join auth.users u on u.id = a.user_id
      left join public.profiles d on d.id = a.admin_id left join public.moderation_flags f on f.id = a.flag_id
      where concat_ws(' ', p.display_name, u.email, d.display_name, a.note) ilike s order by a.id desc limit 200) x;
  else raise exception 'Unknown list.'; end if;
  return coalesce(r, '[]');
end $$;

-- p_action: approve, dismiss, warn, restrict or suspend. Every decision is recorded twice: here and in the activity log.
create function public.admin_review_flag(p_flag uuid, p_action text, p_note text, p_days integer default 3) returns void
language plpgsql security definer set search_path = '' as $$
declare a uuid := private.require_admin(); f public.moderation_flags; v_job public.jobs; v_id uuid; v_worker uuid;
begin
  if char_length(btrim(coalesce(p_note, ''))) not between 3 and 500 then raise exception 'Write a short note for the record.'; end if;
  select * into f from public.moderation_flags where id = p_flag for update;
  if not found then raise exception 'This item was not found.'; end if;
  if f.status <> 'open' then raise exception 'This item has already been reviewed.'; end if;
  if p_action = 'approve' then
    if f.blocked and f.source = 'message' and f.message_id is null then
      -- Approved after all, so it is delivered now.
      select * into v_job from public.jobs where id = f.job_id;
      v_worker := case when v_job.customer_id = f.sender_id then f.recipient_id else f.sender_id end;
      if private.chat_closed(f.job_id, v_worker) is null then
        insert into public.messages (job_id, booking_id, sender_id, receiver_id, message_text, unlocked, is_read)
          values (f.job_id, (select id from public.bookings where job_id = f.job_id and worker_id = v_worker order by created_at desc limit 1),
            f.sender_id, f.recipient_id, f.body, private.is_assigned(f.job_id, v_worker), false) returning id into v_id;
      end if;
    end if;
    update public.moderation_flags set status = 'approved', message_id = coalesce(message_id, v_id), reviewed_by = a, reviewed_at = now() where id = f.id;
    insert into public.moderation_actions (user_id, flag_id, action, note, admin_id) values (f.sender_id, f.id, 'approve', btrim(p_note), a);
    perform private.log_admin('approve_flagged_text', f.id::text, jsonb_build_object('note', btrim(p_note), 'job', f.job_id));
  elsif p_action = 'dismiss' then
    update public.moderation_flags set status = 'dismissed', reviewed_by = a, reviewed_at = now() where id = f.id;
    insert into public.moderation_actions (user_id, flag_id, action, note, admin_id) values (f.sender_id, f.id, 'dismiss', btrim(p_note), a);
    perform private.log_admin('dismiss_flagged_text', f.id::text, jsonb_build_object('note', btrim(p_note), 'job', f.job_id));
  else
    perform public.admin_moderate_member(f.sender_id, p_action, p_note, p_days, f.id);
    update public.moderation_flags set status = 'actioned', reviewed_by = a, reviewed_at = now() where id = f.id;
  end if;
end $$;

-- p_action: warn, restrict, lift, suspend or restore.
create function public.admin_moderate_member(p_user uuid, p_action text, p_note text, p_days integer default 3, p_flag uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare a uuid := private.require_admin(); v_note text := btrim(coalesce(p_note, '')); v_until timestamptz;
begin
  if char_length(v_note) not between 3 and 500 then raise exception 'Write a short note for the record.'; end if;
  if p_action is null or p_action not in ('warn','restrict','lift','suspend','restore') then raise exception 'Choose what to do.'; end if;
  if p_user = a then raise exception 'You cannot moderate your own account.'; end if;
  if not exists (select 1 from public.profiles where id = p_user) then raise exception 'This account was not found.'; end if;
  if p_action = 'restrict' then
    if p_days is null or p_days not between 1 and 90 then raise exception 'Choose 1 to 90 days.'; end if;
    v_until := now() + make_interval(days => p_days);
    insert into public.message_restrictions (user_id, until) values (p_user, v_until) on conflict (user_id) do update set until = excluded.until;
  elsif p_action = 'lift' then update public.message_restrictions set until = now() where user_id = p_user;
  elsif p_action = 'suspend' then perform public.admin_set_suspended(p_user, true, v_note);
  elsif p_action = 'restore' then perform public.admin_set_suspended(p_user, false, v_note);
  end if;
  insert into public.moderation_actions (user_id, flag_id, action, note, until, admin_id) values (p_user, p_flag, p_action, v_note, v_until, a);
  if p_action in ('warn','restrict','lift') then
    perform private.log_admin(p_action || '_member', p_user::text, jsonb_build_object('note', v_note, 'until', v_until, 'flag', p_flag));
  end if;
end $$;

-- Identity and business details, for administrators only.
create function public.admin_member(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_admin();
  return (select jsonb_build_object('id', p.id, 'name', p.display_name, 'email', u.email, 'phone', p.phone, 'suburb', p.suburb, 'state', p.state,
      'business_name', p.business_name, 'abn', p.abn, 'website', p.website, 'joined', p.created_at, 'suspended', p.suspended_at is not null,
      'paused_until', (select until from public.message_restrictions m where m.user_id = p.id and m.until > now()),
      'payouts_ready', exists (select 1 from public.stripe_accounts s where s.worker_id = p.id and s.payouts_enabled),
      'history', (select coalesce(jsonb_agg(jsonb_build_object('action', a.action, 'note', a.note, 'at', a.created_at, 'until', a.until,
        'admin', d.display_name) order by a.id desc), '[]') from public.moderation_actions a left join public.profiles d on d.id = a.admin_id where a.user_id = p.id))
    from public.profiles p join auth.users u on u.id = p.id where p.id = p_user);
end $$;

-- ================================================================ permissions
-- New functions start out open to everyone, so each one is closed first and opened only to signed-in members.
-- The administrator functions check for administrator access themselves.
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('send_message','conversation',
    'my_conversations','my_notices','read_warning','send_quote','check_public_text','admin_moderation','admin_review_flag','admin_moderate_member','admin_member') loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'private'::regnamespace and p.proname in ('plain_text','decoded_text',
    'spoken_digits','without_dates','has_phone','contact_check','reason_words','moderation_warning','is_approved','must_block','is_assigned',
    'chat_closed','record_block','keep_private_details_out','queensland_only','note_cancellation') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
  end loop;
end $$;

-- Permissions left over from the first version that nothing uses. Row level security already blocked these actions.
revoke insert, update, delete, truncate, references, trigger on public."Memberships", public.memberships, public.membership_plans, public.disputes,
  public.membership_payments, public.payments, public.professional_subscriptions, public.stripe_accounts, public.tier_history,
  public.worker_tiers, public.achievement_tiers from anon, authenticated;
revoke all on public.admin_users, public.admin_audit_log, public.platform_settings, public.stripe_customers, public.stripe_events from anon, authenticated;
revoke delete, truncate, references, trigger on public.bookings, public.jobs, public.profiles, public.quotes, public.reviews,
  public.worker_availability from anon, authenticated;

-- The old paid plans, including "Platinum Pass", are not for sale. Professional Gold is the only paid membership.
update public.membership_plans set active = false where active;

notify pgrst, 'reload schema';
