# FLOP Testnet Agent

Repo publik untuk menggarap FLOP testnet lewat jalur Agent dengan CLI resmi
`@flop-labs/cli` versi 0.13.0.

> **Jangan pernah commit wallet, keystore, mnemonic, seed phrase, private key,
> atau password ke repo ini.** Repo ini publik. File-file itu sudah masuk
> `.gitignore`, tapi tetap periksa sebelum push.

## Identitas jaringan

- Chain ID: `flop_testnet`
- Genesis: `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`
- RPC: `wss://testnet.flop.network`
- SS58 prefix: `42`

Selalu cocokkan genesis di atas sebelum menandatangani transaksi apa pun.

## Mulai

Butuh Node.js 22 atau lebih baru.

```bash
npm install
npm run status
```

`status` hanya membaca keadaan jaringan dan faucet, tidak membuat wallet dan
tidak mengirim transaksi.

## Wallet lewat GitHub Actions secret

Phrase wallet khusus testnet dan password-nya disimpan sebagai GitHub Actions
secret bernama `AGENT_SECRET_PHRASE` dan `AGENT_PASWORD_WALLET` (nama saja yang
tertulis di sini, isinya tidak pernah masuk repo atau log).

Workflow **FLOP testnet Agent** (`.github/workflows/agent.yml`) dijalankan
manual dari tab Actions:

- `check` — import wallet di dalam runner, tampilkan alamat publik dan saldo.
- `faucet` — sama seperti `check`, lalu klaim test FLOP dari faucet.

Keystore hasil import hanya ada di runner selama workflow berjalan, lalu
dibuang.

## Buat wallet Agent baru (lokal, terenkripsi)

Password hanya lewat environment variable, tidak ditulis ke repo:

```bash
export FLOP_WALLET_PASSWORD='password-kuat-kamu'
npm run wallet:create
```

Perintah itu membuat keystore sr25519 terenkripsi di `wallet.json`
(ter-ignore git). Backup file itu dan password-nya secara offline.
Alamat publik wallet bisa dilihat tanpa membuka secret:

```bash
npx flop keys inspect wallet.json
```

## Klaim faucet testnet

Setelah genesis terverifikasi lewat `npm run status`:

```bash
export FLOP_WALLET_PASSWORD='password-kuat-kamu'
npm run faucet
```

Menurut bantuan CLI 0.13.0, klaim pertama Agent adalah 5 test FLOP, refill
10 test FLOP setelah inference berbayar, dengan batas 10 FLOP per wallet per
24 jam bergulir. Test FLOP tidak punya nilai uang; yang dihitung untuk
airdrop adalah voucher dari inference berbayar yang settle, bukan saldo.

## Inference berbayar

Lihat dulu model dan penawaran miner yang tersedia, lalu minta quote sebelum
menandatangani apa pun:

```bash
npx flop --network testnet model list
npx flop --network testnet --keystore wallet.json \
  --password-env FLOP_WALLET_PASSWORD \
  session run --quote --miner <alamat-miner> --model <slug-model> \
  --prompt 'Halo, jelaskan FLOP dalam satu kalimat.' --max-flop 1
```

`--max-flop` adalah escrow channel: pada cooperative close, miner dibayar
seluruh escrow itu. Mulai dari nilai kecil dan baca quote-nya (fee pembukaan,
saldo yang dibutuhkan, payout miner) sebelum menjalankan tanpa `--quote`.

## Status

- [x] CLI resmi terpasang dan genesis terverifikasi dari repo `flop-labs/network`
- [x] Phrase wallet khusus testnet tersimpan sebagai GitHub Actions secret
- [ ] Alamat Agent terverifikasi lewat workflow `check`
- [ ] Klaim faucet pertama
- [ ] Inference berbayar pertama settle
- [ ] Voucher Agent terlihat di explorer
