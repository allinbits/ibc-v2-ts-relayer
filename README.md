Tentative Instructions.

Requires:
- node >= v20
- pnpm 

To install pnpm run:
`npm install -g pnpm`

Once you clone the repo:

```
cd ibc-v2-ts-relayer
pnpm install
```

In order to test the relayer you need 2 running SDK >= 0.50 chains running with IBC v2 wired and enabled.

Easiest way is to scaffold 2 chains using the latest Ignite CLI (build from repo)

In the second one, you'll have to adjust the config.yml file to ensure API/RPC/faucet are running on different ports.

To do this, modify the first (and only) validator in config.yml like so:

```
- name: alice
  bonded: 100000000stake
  config:
    p2p:
      laddr: "tcp://0.0.0.0:26659"
    rpc:
      laddr: "tcp://0.0.0.0:26658"
  app:
    api: 
      swagger: true
      enable: true
      address: "tcp://localhost:1318"
      max-open-connections: "1000"
    grpc:
      enable: true
      address: "localhost:9091"
  rpc:
    address: "0.0.0.0:26658"
```

and the faucet port as needed.

Then start both chains with `ignite chain serve`.

The `src/index.ts` file is currently configured to look for 2 chains on `localhost:26657` and `localhost:26658` called `chaina` and `chainb` accordingly.
It sets up an IBC v1 and an IBC v2 connection between them.
Modify as needed.

The `src/utils/signers.ts` file currently has the mnemonic for the relayer account hard-coded (reading from keyring pending). Again modify as needed.

Once the above have been setup:

`node dist/index.js` will start the relayer and do V1 and v2 handshaking between the 2 chains and start relaying messages for the 2 paths (v1 and v2)

Below you will find the basic code (in Typescript) to craft an MsgSendPacket message in order to create an IBC v2 Transfer transaction:

First we create the FungibleTokenPacketData (V2 transfer app) and proto-encode it to a Uint8Array:

```
      const packetData = FungibleTokenPacketData.encode(({
        amount: <amount>,
        denom: <denom>,
        sender: <senderAddress>,
        receiver: <receiverAddress>,
        memo: <optionalMemo>,
      } as FungibleTokenPacketData)).finish();
```

This can also be JSON or solidity ABI encoded (instead of proto-encoded) chosen by the encoding field in the payload struct.
The payload struct is constructed as follows:

```
      const payloadV2 =  Payload.fromPartial({
        sourcePort: 'transfer',
        destinationPort: 'transfer',
        version: 'ics20-1',
        encoding: "application/x-protobuf", // can also be "application/json" or "application/x-solidity-abi"
        value: packetData, // the byte[] above
      });
```

Finally we build the message like so:

```
      const msg = MsgSendPacket.fromPartial({
        sourceClient: <sourceClientId>, //e.g. "07-tendermint-1"
        signer: <signerAddress>,
        payloads: [payloadV2], // an array of payloads such as the one above
        timeoutTimestamp: <unixTimestamp> // in SECONDS
      })
```
## Ethereum as a host of gno.land light clients

`src/clients/ethereum/host.ts` relays to [GnoLightClient](https://github.com/gnolang/gno-eth-ibc) contracts
behind the solidity-ibc-eureka v3.0.2 ICS26Router; `gnoibc.ts` holds its header and proof encoders, checked
byte for byte against the Go encoder (`src/clients/ethereum/testdata/gnoibc-vectors.json`, from
`go run ./cmd/genfixtures -ts-out …` in gno-eth-ibc's `fixtures/`). The contract ABI and bytecode in
`src/clients/ethereum/artifacts/` are generated with `pnpm gen:eth-artifacts` (`GNO_ETH_IBC` points at a
gno-eth-ibc checkout with a Foundry build; each file records the source commit).

End to end on local chains (`pnpm test:eth-host:e2e`): run `make e2e-local` in gno-eth-ibc first. It leaves
the gno testnet (`127.0.0.1:26657`) and anvil (`127.0.0.1:8545`) running with the router deployed
(`contracts/deployments/local.json`). The test then deploys a GnoLightClient through `createGnoClient`, adds
it with `registerCounterParty`, sends an ICS20 transfer from gno over a placeholder Ethereum client (created
with `createEthereumClient`), relays it with `updateClient`, `getPacketProofV2` and `receivePacketsV2`, and
checks the ack and the voucher balance. Environment: `GNO_ETH_IBC` (default `../gnolang/gno-eth-ibc`),
`GNO_RPC`, `ETH_RPC`, `ETH_PRIVATE_KEY` and `GNO_MNEMONIC` (defaults: the public dev keys of anvil and of the
testnet's test1 account).

## gno.land as a host of Ethereum light clients

The gno client relays Ethereum (`relayer add-ethereum-chain -c <chain-id> -r <ICS26Router> -b <beacon API>
[-p <proof RPC>]`) to the Ethereum light client of the IBC core realm
(`gno.land/p/aib/ibc/lightclient/ethereum/v0` in gno-realms, which needs the chain's `crypto/bls12381`
natives). Heights of an Ethereum client are finalized beacon slots.

- `createEthereumClient` and the counterparty registration (the router's empty merkle prefix) are MsgRun
  scripts, built by `src/clients/gno/ethereum.ts`.
- Updates and packets are MsgCalls to `gno.land/r/aib/ibc/ethrelay`, whose arguments are messages in the
  `gno.land/p/aib/encoding/wire/v0` format (`src/clients/ethereum/wire.ts`). An update carries the sync committee's
  non-signers, not its keys; one that crosses sync committee periods takes several transactions, each sent
  once gno's block time has reached its signature slot.
- Storage proofs are taken with `eth_getProof` at finalized blocks, 64 to 96 blocks behind head. Most public
  RPCs refuse that; set the chain's proof RPC (`-p`) to one that serves it, such as an archive node.
- The relay loop reads the router's packet and acknowledgement events up to the finalized slot, each round
  scanning from the bound the last one reached, so a packet is relayed in the round its slot is final (two
  to three epochs after its block) and the loop never stands waiting for finality. From Gloas on (Sepolia is
  past it, from epoch 353024), a beacon block commits only to the previous execution payload, so an event
  needs a finalized slot past its own and the scan stops one slot short of the finalized one; on a chain
  before Gloas a finalized slot's proof covers its own block's events, and the scan reaches it.
- Writes to Ethereum (receives, acknowledgements, timeouts) return after one confirmation. Until the change
  they make is in the router's finalized state, the loop's floor stays below the event they answer, so that
  after a reorg drops one, a later round, after a restart too, sends it again.
- A packet sent to Ethereum is timed out once its timeout has passed at the finalized slot, where the proof of
  non-receipt is taken, not at the head: gno's Ethereum client verifies the proof against the timestamp it
  stores for the finalized slot, that of the execution block the slot commits to, which from Gloas on is a
  slot or more before the slot's own time. Past its timeout at the head but not yet at the finalized slot,
  the packet waits, and is neither delivered nor timed out until finality reaches it.

Gas on gno.land: about 40M per update (50M when it crosses a period), 94M to receive a packet, 63M per
acknowledgement.

Amounts on gno.land are 256-bit since gno-realms ADR 0005: the transfer realm takes `uint256` amounts
(`transfer.Transfer(client, receiver, denom, amount, timeout, memo)` with the amount in decimal digits) and
renders every amount, voucher balances included, as a decimal JSON string, never a JSON number. Vouchers are
`gno.land/p/nt/grc20/v1` tokens registered in `gno.land/r/nt/grc20reg/v1`, with the decimals governance set for
their denom. The relayer itself never parses an amount: packets travel as bytes; the e2e suite reads the renders
as strings.

## Arc (gno.land ⇄ Arc)

[Arc](https://github.com/circlefin/arc-node) is Circle's EVM L1 (Malachite consensus, USDC gas, instant
finality). It runs the same contracts as the Ethereum side, deployed unchanged, so gno.land → Arc is the
Ethereum host path (`host.ts`: GnoLightClient updates, `recvPacket`/`ack`/`timeout` on the router), with gas
priced by EIP-1559 and no chain fees to store. Arc → gno.land goes to the Arc light client of the IBC core realm
(`gno.land/p/aib/ibc/lightclient/arc/v0` in gno-realms `feat/arc-ibc`, design in its ADR 0005): an update proves a
block B from B's own state (the validator registry, by storage proofs) and certifies it with the commit
certificate of B+1. Heights of an Arc client are `{0, Arc block number}`.

Configuring a path (Arc testnet, chain id 5042002; the gno-side client ids are `arc-N`):

```sh
# the EVM key that pays USDC gas on Arc (a 0x private key or a mnemonic), and the gno.land key
relayer add-mnemonic -c 5042002 -m 0x<private key>
relayer add-mnemonic -c test-arc-1
relayer add-gas-price -c test-arc-1 0.001ugnot
# the Arc chain's settings: router, RPCs and the router's deployment block
relayer add-arc-chain -c 5042002 -r <ICS26Router> -f <deploy block> \
  [--cert-rpc https://rpc.testnet.arc.io] [-p https://rpc.drpc.testnet.arc.io]
# existing clients: gno's Arc client arc-1, and the router's client of gno.land, client-0
relayer add-existing-path --ibcv 2 -s test-arc-1 --st gno --surl <gno RPC> --squery <tx-indexer> \
  -d 5042002 --dt arc --durl https://rpc.testnet.arc.io --sclient arc-1 --dclient client-0
relayer relay
```

`add-path --ibcv 2 ... --dt arc` creates both clients instead (the Arc one with ethrelay `CreateArcClient`,
trusting Arc's latest block, a 14-day trusting period, 90 s of clock drift and a 1/3 trust level) and registers
the counterparties. One path relays both directions.

- Arc's public RPCs serve `eth_getProof` at the latest block only. Every delivery from Arc therefore reads one
  snapshot of the latest block, with the registry's proof and the router commitments it is about to prove,
  identifies the block by its state root, retrying when the chain moves between the calls, updates gno's client
  to it (`UpdateArcClient`), and sends its packets, acks or timeouts with proof height B, from that snapshot.
  The validator set's storage nodes are sent only when the registry's storage root differs from the one the
  client trusts (read from its render, `registry_storage_root`).
- Certificates (`arc_getCertificate`) and proofs come from separate RPCs. On the testnet they default to the
  official RPC (`https://rpc.testnet.arc.io`, certificates, no `eth_getProof`) and drpc
  (`https://rpc.drpc.testnet.arc.io`, `eth_getProof` at `latest` and the snapshot's headers); elsewhere both
  default to the path's node. Blockdaemon's testnet RPC serves both but at times answers with a compressed body
  and no `Content-Encoding`.
- Arc's finality is instant: the loop treats a write to Arc as final once included, and an Arc event is
  provable in its own block.
- Gas on gno.land (gno-realms ADR 0005, 21 validators): about 15M per update, about 171M when it reads a changed
  validator set, about 206M to create the client; packets as for Ethereum.
- Not supported: misbehaviour monitoring of Arc, and `SubmitArcMisbehaviour`.

The Arc encoders (`src/clients/arc/wire.ts`) are checked byte for byte against the Go relayer's
(`src/clients/arc/testdata/arc-vectors.json`, from gno-eth-ibc's `relayer/cmd/arc-ts-vectors`).
