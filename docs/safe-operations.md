# Running a fund's Safe

A Safe is a shared account on the Gnosis chain. Money leaves it only when enough of its owners
sign. Nobody, including La Caisse, can undo a transaction or recover a lost key for you.

## Set it up

1. Choose **2 of 3**: three owners, two signatures. The three owners are **three different
   people**, so that no one can pay alone and one person can be away.
2. Use at least **one hardware wallet**, ideally two, added as external owners. They sign in
   Safe{Wallet} (app.safe.global). With two hardware wallets and one passkey, every payment
   needs at least one hardware wallet.
3. Team owners first create their signing passkey ("Your signing passkey", on the Accounts
   page). It is separate from the passkey used to log in.
4. For each external wallet, **check the address with its holder by phone or in person**. Do
   not trust an address received by mail or chat alone.
5. When the Safe is created, **note its address** outside La Caisse. Before the first deposit,
   open the Safe in Safe{Wallet} directly (not through a link in La Caisse or a mail) and check
   the address, the owners and the threshold there. When the Safe's page says the address is
   not confirmed, nobody deposits: an owner compares it with the noted address, or with the one
   another owner reads out from their own Safe{Wallet}, then presses "I compared this address".
   The mail about it names the address and comes again if the address changes.
6. Send a **small amount in**, then send a **small amount out** with real signatures. Only
   then send the rest.

Keep reserves in **EURe or xDAI**. The fund's own token is not a reserve: the fund's minter
can create and burn it.

## Signing

Read what the signing screen shows (amount, recipient, owners) and compare it with what you
expect. A hardware wallet owner checks it again in Safe{Wallet}: that check does not depend on
La Caisse. Transactions created only in Safe{Wallet} do not appear in La Caisse.

## Where you sign

Once it is switched on, signing happens on one address, `sign.lacaisse.eu`. La Caisse takes
you there when you press Sign, and brings you back afterwards. Before you use your passkey,
**check that the address bar shows exactly that address**. Nobody will ask you to use that
passkey anywhere else, by mail, chat or phone. If someone does, stop and call the other owners.
Owners with a wallet of their own, such as a hardware wallet, sign in Safe{Wallet} instead.

The signing page shows the amounts and addresses in full and names only a few well-known
tokens. It shows no text that someone typed, such as notes or labels. Compare the address and
the amount with what you expect.

**Moving an old key.** A key made before the switch still works on the new address, so
nothing breaks. But it has the protection of the signing address only once it has been
moved and the owner change has been executed on each Safe. The Safe page's Signers tab marks
owners who still have such a key "older key". To move it, open the signing page for your key
and choose "Move to a key for this address". The old key remains an owner, and keeps signing,
until the swap is done, so you can sign the swap with it yourself. On each Safe you own, an
owner (you or another) proposes the swap to your new key and the owners sign it, as in "When a
device is lost". When a Safe needs your old key to reach its threshold, the page asks you to
confirm that you keep it until the swap is executed.

## When a device is lost

- **Phone or computer with a signing passkey**: log in from another device and choose "Replace
  (lost device)" on the signing passkey card. Then, on each Safe it owns, another owner
  proposes the swap to the new key and the owners sign it. The old key stays an owner until
  that swap is executed, so do it the same day. If someone may have the device, also reset
  your password and tell the other owners.
- **Hardware wallet**: restore it from its recovery phrase. If that is not possible, or someone
  else may have the phrase, the other owners replace that owner ("Replace" in the Safe's owner
  list).
- With 2 of 3, losing one key is recoverable. **Losing two is not**: fix a lost key at once.

## Mails you will receive

Fund owners and the Safe's owners are told when: a Safe is created; a transaction is
proposed, signed or executed; owners or the number of signatures change; a signing passkey is
registered or replaced; a Safe's configuration or address looks wrong; a Safe's address needs
to be confirmed (once per Safe) or was confirmed. Your login passkeys and password
resets send their own notices.

**If you did not expect a mail**: do not sign anything. Call the other owners on a number you
already know. Open La Caisse by typing its address yourself, not through a link. Reject the
pending transaction if there is one (rejecting needs signatures too). If it concerns your
account, reset your password. If something was already executed, check every other pending
transaction and the owner list in Safe{Wallet}.
