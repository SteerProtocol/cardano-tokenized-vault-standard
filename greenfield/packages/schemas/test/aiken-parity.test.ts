import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  UQTY_MAX,
  blake2b224Hex,
  blake2b256Hex,
  decodePlutusData,
  encodePlutusDataHex,
  hexToBytes,
  initialEpochState,
  pdBytes,
  pdConstr,
  pdInt,
  pdList,
  utf8ToBytes,
  type ClaimDatum,
  type ClaimEscrowDatum,
  type ConfigDatum,
  type PositionSlotDatum,
  type RegistryDatum,
  type RequestDatum,
  type RequestEscrowDatum,
  type StateDatum,
  type ValuationEnvelope,
} from "@cvs/core";
import {
  applyCip113Issuance,
  applyFactoryMint,
  applyUplcParams,
  applyVaultMint,
  decodeAdminLogicRedeemer,
  decodeBatchLogicRedeemer,
  decodeCip68MetadataDatum,
  decodeClaimDatum,
  decodeClaimEscrowDatum,
  decodeClaimLogicRedeemer,
  decodeConfigAction,
  decodeConfigDatum,
  decodeEpochLogicRedeemer,
  decodeFactoryMintRedeemer,
  decodeGuardRedeemer,
  decodeInitVaultRedeemer,
  decodeLifecycleLogicRedeemer,
  decodeManagedLogicRedeemer,
  decodeMetadataAction,
  decodePositionSlotDatum,
  decodeRegistryDatum,
  decodeRegistrySpendRedeemer,
  decodeRequestDatum,
  decodeRequestEscrowDatum,
  decodeRequestWithdrawRedeemer,
  decodeStateDatum,
  decodeSyncLogicRedeemer,
  decodeValuationEnvelope,
  decodeVaultMintRedeemer,
  decodeVaultPublishRedeemer,
  decodeVaultWithdrawRedeemer,
  encodeAdminLogicRedeemer,
  encodeBatchLogicRedeemer,
  encodeCip68MetadataDatum,
  encodeClaimDatum,
  encodeClaimEscrowDatum,
  encodeClaimLogicRedeemer,
  encodeConfigAction,
  encodeConfigDatum,
  encodeEpochLogicRedeemer,
  encodeFactoryMintRedeemer,
  encodeGuardRedeemer,
  encodeInitVaultRedeemer,
  encodeLifecycleLogicRedeemer,
  encodeManagedLogicRedeemer,
  encodeMetadataAction,
  encodePositionSlotDatum,
  encodeRegistryDatum,
  encodeRegistrySpendRedeemer,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeRequestWithdrawRedeemer,
  encodeStateDatum,
  encodeSyncLogicRedeemer,
  encodeValuationEnvelope,
  encodeVaultMintRedeemer,
  encodeVaultPublishRedeemer,
  encodeVaultWithdrawRedeemer,
  hashPlutusV3Script,
  loadCvsBlueprint,
  unwrapCborByteString,
  wrapCborByteString,
  type Cip57Blueprint,
  type CvsBlueprintIndex,
} from "@cvs/schemas";

// Identical CBOR hex constants verified bidirectionally inside `greenfield/contracts/lib/cvs/parity_test.ak`
// via Aiken's own Plutus V3 `aiken/cbor.{serialise, deserialise}`!
const AIKEN_GOLDEN_CBOR = {
  config:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f581cffffffffffffffffffffffffffffffffffffffffffffffffffffffffffd8799f5820111111111111111111111111111111111111111111111111111111111111111100ff01d8799f58200101010101010101010101010101010101010101010101010101010101010101d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd8799fd8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ffffd87a9f4673765553444d581cc5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5d8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ff581cc6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6581cc7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7d87a80ffd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b19ea6018fa9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2ffffd8799fd8799fd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaffffff1903e801d8799f1a3b9aca00ffd8799f1832181918641903e8d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ffffd87a9f9fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffff07081a05265c001a000927c01a0036ee801a000186a0d8799f58200101010101010101010101010101010101010101010101010101010101010101ffffd8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffd8799fd87b9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1455041555345ffffd8799fd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffd87a801a0a4cb8001a240c84001a001e8480ffd8799fd8799fd8799f58200101010101010101010101010101010101010101010101010101010101010101d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd8799fd8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ffffd87a9f4673765553444d581cc5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5d8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ff581cc6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6581cc7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7d87a80ffd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b19ea6018fa9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2ffffd8799fd8799fd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaffffff1903e801d8799f1a3b9aca00ffd8799f1832181918641903e8d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ffffd87a9f9fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffff07081a05265c001a000927c01a0036ee801a000186a0d8799f58200101010101010101010101010101010101010101010101010101010101010101ffffd8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffd8799fd87b9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1455041555345ffffd8799fd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffd87a801a0a4cb8001a240c84001a001e8480ff1b000001a3185c5000ffff1a001e8480ff",
  state:
    "d87a9f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01182a1a004c4b401a004ac4a01a002625a0d87c9f1a000f3e58d87a80ffd8799fd8799f051b0000018bcfe56800ffffd8799fd8799f19303918631b0000018b944a9e0018691864ffffd8799fd8799f0739c34f192710011903e89fd8799f5820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e21a0007a120d8799f1a000dbba0ffffffffffd8799fd8799f00d87980d87a80d87a80d87a80000000000000010000ffffff",
  request:
    "d87b9f444354565303d8799f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd8799fd87a9f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1ffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffffff1a000157c0ffd8799f01d879801a009896801a00895440d8799fd87a9f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1ffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffffffd879801a001e84801a0007a120d87a80d8799f03ffffff",
  claim:
    "d87c9f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ffd8799f5820222222222222222222222222222222222222222222222222222222222222222201ffd879801a004c4b40d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ff1a001e8480ff",
  registry:
    "d87d9f444354565303581cffffffffffffffffffffffffffffffffffffffffffffffffffffffffd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a809fd8799f01d8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd87a80ffff5f584068747470733a2f2f73746565722e66696e616e63652f6376732d72656769737472792f61616161616161616161616161616161616161616161616161616161615833616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161ffff",
  positionSlot:
    "d87e9f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa5820b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2d8799f1863ffff",
  requestEscrow:
    "d87f9f44435456530300d8799f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd8799fd87a9f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1ffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffffff1a000157c0ffff",
  claimEscrow:
    "d905009f44435456530302d8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff",
  cip68Ada:
    "d8799fad446e616d654f537465657220414441205661756c74467469636b657245737641444148646563696d616c73064b6465736372697074696f6e4f4356532d3320414441205661756c74446c6f676f50697066733a2f2f516d4164614c6f676f45696d61676550697066733a2f2f516d4164614c6f676f4375726c5568747470733a2f2f73746565722e66696e616e63654c6376735f7374616e64617264454356532d33487661756c745f69645838616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616151756e6465726c79696e675f706f6c696379404f756e6465726c79696e675f6e616d65404e666163746f72795f706f6c696379404763757261746f7245537465657201d87980ff",
  cip68Native:
    "d8799faa446e616d65505374656572205553444d205661756c74467469636b65724673765553444d48646563696d616c73064b6465736372697074696f6e504356532d33205553444d205661756c74446c6f676f51697066733a2f2f516d5573646d4c6f676f4c6376735f7374616e64617264454356532d33487661756c745f69645838616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616151756e6465726c79696e675f706f6c696379583864316431643164316431643164316431643164316431643164316431643164316431643164316431643164316431643164316431643164314f756e6465726c79696e675f6e616d654835353533343434644e666163746f72795f706f6c6963795838666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666601d87980ff",
  bignumList:
    "9fc250ffffffffffffffffffffffffffffffffc350fffffffffffffffffffffffffffffffec249010000000000000000c3490100000000000000001bffffffffffffffff3bffffffffffffffffff",
  valuationEnvelope:
    "d8799f4443545653039fd8799fd87980d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd87980d8799f1903e81907d0ff9fd8799f18641863ffd87e9f18321831ffffffd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad87980d87b9f04182907ffd8799f1903e81907d0ff1903e81864190384ffff44deadbeefff",
  initVaultRedeemer:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff0001d8799f02ffd8799f03ffff",
  syncLogicRedeemer:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff0001d8799f1a000f42401a000dbba0ffff",
  batchLogicRedeemer:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff009fd8799fd8799f5820222222222222222222222222222222222222222222222222222222222222222201ff01d8799f02ff00ffffd8799f03ffff",
  adminLogicRedeemer:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ffd8799f00ffd8799fd87a9f1a0003d09001ffffff",
  lifecycleLogicRedeemer:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ffd87a80d87a9f00ffff",
  managedLogicRedeemer:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff00d87a9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e21a0007a120d8799f5820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1ffd87a80ffff",
  epochLogicRedeemer:
    "d8799f444354565303581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad8799f5820111111111111111111111111111111111111111111111111111111111111111100ff00d87b9f1a009896800304ffff",
  guardDelegate: "d8799f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bff",
  guardCancel: "d87a9f01ff",
  guardExpiry: "d87b9f02ff",
  reqWithdrawRec: "d87980",
  reqWithdrawSettle: "d87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bff",
  vaultMintInit: "d8799f0001d8799f02ffff",
  vaultMintSupply:
    "d87a9fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff",
  vaultMintBurn:
    "d87b9fd8799f5820222222222222222222222222222222222222222222222222222222222222222201ffff",
  vaultWithdraw:
    "d8799fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff",
  vaultPublish: "d87980",
  factoryMintInit: "d8799f00ff",
  factoryMintReg: "d87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0201ff",
  factoryMintBurn: "d87b9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaff",
  regSpendTemplates: "d8799f00ff",
  regSpendAdmin: "d87a9f01ff",
  regSpendDeployer: "d87b9f02ff",
  claimLogic:
    "d8799f4443545653039fd8799fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ff001a000186a0ffffff",
  configPropose:
    "d8799fd8799fd8799f58200101010101010101010101010101010101010101010101010101010101010101d87a9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1445553444dffd8799fd8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ffffd87a9f4673765553444d581cc5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5d8799f581cc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2581cc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3581cc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4ff581cc6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6581cc7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7d87a80ffd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b19ea6018fa9f581ce2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2ffffd8799fd8799fd87a9f581caaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaffffff1903e801d8799f1a3b9aca00ffd8799f1832181918641903e8d8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a80ffffd87a9f9fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffff07081a05265c001a000927c01a0036ee801a000186a0d8799f58200101010101010101010101010101010101010101010101010101010101010101ffffd8799f581c10101010101010101010101010101010101010101010101010101010581c11111111111111111111111111111111111111111111111111111111d8799f581c12121212121212121212121212121212121212121212121212121212ff581c13131313131313131313131313131313131313131313131313131313581c14141414141414141414141414141414141414141414141414141414581c15151515151515151515151515151515151515151515151515151515581c16161616161616161616161616161616161616161616161616161616d8799f581c17171717171717171717171717171717171717171717171717171717ffd8799f581c18181818181818181818181818181818181818181818181818181818ffd8799f581c19191919191919191919191919191919191919191919191919191919ffd8799f581c1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1affffd8799fd8799fd8799f581c0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0affffd8799fd87b9f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1455041555345ffffd8799fd87a9f581c0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0bffffd87a801a0a4cb8001a240c84001a001e8480ff1b000001a3185c5000ff001a0007a120ff",
  configCancel: "d87a9f00ff",
  configDelegateExec:
    "d87b9fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff",
  configBurnClose:
    "d87c9fd8799f5820222222222222222222222222222222222222222222222222222222222222222201ffff",
  metaUpdate: "d8799f00ff",
  metaBurnClose:
    "d87a9fd8799f5820111111111111111111111111111111111111111111111111111111111111111100ffff",
} as const;

describe("@cvs/schemas Aiken-vs-TypeScript CBOR, Blake2b & UPLC Golden Parity", () => {
  it("matches RFC 7693 Blake2b-224/256 test vectors and ALL 39 validator hashes in plutus.json", () => {
    // RFC 7693 official test vectors for empty input & "abc"
    assert.equal(
      blake2b256Hex(new Uint8Array(0)),
      "0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8",
    );
    assert.equal(
      blake2b256Hex(utf8ToBytes("abc")),
      "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319",
    );
    assert.equal(
      blake2b224Hex(new Uint8Array(0)),
      "836cc68931c2e4e3e838602eca1902591d216837bafddfe6f0c8cb07",
    );

    const raw: Cip57Blueprint = JSON.parse(
      readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"),
    );
    assert.ok(raw.validators.length >= 13);
    for (const v of raw.validators) {
      assert.equal(
        hashPlutusV3Script(v.compiledCode),
        v.hash,
        `Plutus V3 hash mismatch for ${v.title}`,
      );
    }
  });

  it("matches `aiken blueprint apply` byte-for-byte for cip113_issuance, vault_mint, and 2-param factory_mint", () => {
    const raw: Cip57Blueprint = JSON.parse(
      readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"),
    );
    const bp = loadCvsBlueprint(raw);

    // 1. cip113_issuance(vault_id) — 1 param (odd 4-bit FLAT shift, re-aligned internal ByteStrings!)
    const cip = applyCip113Issuance(bp, "aa".repeat(28));
    assert.equal(cip.sizeBytes, 1176);
    assert.equal(cip.hash, "2249d1fb9b39177545b853974b8b96cd4e089187932b3a0965c1f13e");
    assert.equal(
      blake2b256Hex(cip.compiledBytes),
      "c7787db1fc3ab2fd2f260b62e5a25360a2e6860dcbff1cfaf1fb59886edb6fc0",
    );

    // 2. vault_mint(seed) — 1 Constr OutputReference param
    const vm = applyVaultMint(bp, { transactionId: "11".repeat(32), outputIndex: 0 });
    assert.equal(vm.sizeBytes, 2517);
    assert.equal(vm.hash, "b3fe8ddb4eaef6b5df6a8715dd15e2f7684ed4fb535dcb99e9820c81");
    assert.equal(
      blake2b256Hex(vm.compiledBytes),
      "44e788b18a39a4cb5b2a372973896ac25df5848079267583d93892056b8c6028",
    );

    // 3. factory_mint(factory_seed, registry_guard_hash) — 2 params (left-associated nested Apply!)
    const fm = applyFactoryMint(
      bp,
      { transactionId: "22".repeat(32), outputIndex: 1 },
      "33".repeat(28),
    );
    assert.equal(fm.sizeBytes, 4501);
    assert.equal(fm.hash, "bee3923d82f627f63d89005f7aa18ca7e466c180433669abd867181e");
    assert.equal(
      blake2b256Hex(fm.compiledBytes),
      "4959a7270b049cb866e768d74e601a4e9f43a2d39bfd8019f5e6a2c78d712c1f",
    );
  });

  it("handles >255-byte multi-chunk FLAT bytestrings and rejects malformed UPLC/CBOR/arity inputs", () => {
    const bp = loadCvsBlueprint(
      readFileSync(new URL("../../../contracts/plutus.json", import.meta.url), "utf8"),
    );
    const cipBase = bp.validators.get("cip113_issuance.cip113_issuance")!;

    // 0-param application MUST validate and preserve exact script bytes/hash
    const zeroApplied = applyUplcParams(cipBase.compiledBytes, []);
    assert.equal(zeroApplied.compiledCodeHex, cipBase.compiledCodeHex);
    assert.equal(zeroApplied.hash, cipBase.hash);

    // >255-byte multi-chunk FLAT bytestring parity:
    // Step 1 applies a 600-byte Data param (encoded as 255 + 255 + ... + 0x00 chunks in FLAT).
    // Step 2 applies a second param on top of Step 1's output, forcing `readFlatByteString`
    // to read multi-chunk FLAT bytes and re-align them across an odd 4-bit Apply shift!
    const bigPayload = new Uint8Array(600);
    for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff;
    const pBig = pdBytes(bigPayload);
    const p2 = pdInt(42n);
    const staged = applyUplcParams(applyUplcParams(cipBase.compiledBytes, [pBig]).compiledBytes, [p2]);
    const direct = applyUplcParams(cipBase.compiledBytes, [pBig, p2]);
    assert.equal(staged.compiledCodeHex, direct.compiledCodeHex);
    assert.equal(staged.hash, direct.hash);

    // Negative: params = [] MUST still reject invalid CBOR / FLAT
    assert.throws(() => applyUplcParams(new Uint8Array([0x00]), []), /Expected CBOR byte string/);
    assert.throws(() => applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x00, 0x00, 0x61])), []), /Unsupported UPLC version/);

    // Negative: UPLC version != 1.1.0 (1.0.0, 1.2.0, non-minimal VLQ)
    assert.throws(
      () => applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x02, 0x00, 0x61])), [p2]),
      /Unsupported UPLC version/,
    );
    assert.throws(
      () => applyUplcParams(wrapCborByteString(new Uint8Array([0x81, 0x00, 0x01, 0x00, 0x61])), [p2]),
      /Unsupported UPLC version/,
    );

    // Negative: truncated and non-canonical CBOR byte-string headers
    assert.throws(() => unwrapCborByteString(new Uint8Array([0x58])), /Truncated CBOR byte string/);
    assert.throws(() => unwrapCborByteString(new Uint8Array([0x59, 0x01])), /Truncated CBOR byte string/);
    assert.throws(() => unwrapCborByteString(new Uint8Array([0x5a, 0x00, 0x01, 0x00])), /Truncated CBOR byte string/);
    assert.throws(
      () => unwrapCborByteString(new Uint8Array([0x58, 0x05, 1, 2, 3, 4, 5])),
      /Non-canonical CBOR byte string/,
    );
    assert.throws(
      () => unwrapCborByteString(new Uint8Array([0x59, 0x00, 0x18, ...new Uint8Array(24)])),
      /Non-canonical CBOR byte string/,
    );
    assert.throws(
      () => unwrapCborByteString(new Uint8Array([0x5a, 0x00, 0x00, 0x01, 0x00, ...new Uint8Array(256)])),
      /Non-canonical CBOR byte string/,
    );

    // Negative: corrupt fillers (premature 1 bit, multi-byte 0x00 0x01 filler, missing filler) & trailing bytes
    // Error term (4 bits: 0110) followed by valid filler (0001) = 0x61
    const validErrorScript = wrapCborByteString(new Uint8Array([0x01, 0x01, 0x00, 0x61]));
    assert.equal(applyUplcParams(validErrorScript, []).sizeBytes, validErrorScript.length);

    // Premature 1 bit: 0110_1000 = 0x68
    assert.throws(
      () => applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x01, 0x00, 0x68])), []),
      /Failed to apply UPLC parameters/,
    );
    // Multi-byte filler with no terminating 1 bit: 0110_0000 0000_0000 = 0x60 0x00
    assert.throws(
      () => applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x01, 0x00, 0x60, 0x00])), []),
      /Failed to apply UPLC parameters/,
    );
    // Spec-valid multi-byte FLAT filler (0* 1): 0x60 0x01 normalizes cleanly to canonical 0x61
    assert.equal(
      applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x01, 0x00, 0x60, 0x01])), []).compiledCodeHex,
      applyUplcParams(validErrorScript, []).compiledCodeHex,
    );
    // Missing filler: 0x01 0x01 0x00 + 8-bit Var(0) -> 0000 + 00000000 = 12 bits, missing filler after 12 bits -> EOF
    assert.throws(
      () => applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x01, 0x00, 0x00])), []),
      /Failed to apply UPLC parameters/,
    );
    // Trailing byte after valid program
    assert.throws(
      () => applyUplcParams(wrapCborByteString(new Uint8Array([0x01, 0x01, 0x00, 0x61, 0x00])), []),
      /Failed to apply UPLC parameters/,
    );

    // Negative: deep nested constant type & standalone type constructor tags 5/6
    // Build Constant (tag 0100) with type list [7, 5] repeated 65 times + [0] + 0-bit terminator
    const buildConstTypeProgram = (typeTags: readonly number[]): Uint8Array => {
      const bits: number[] = [];
      const pushBits = (val: number, n: number) => {
        for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
      };
      pushBits(0x01, 8);
      pushBits(0x01, 8);
      pushBits(0x00, 8);
      pushBits(0b0100, 4); // Constant
      for (const t of typeTags) {
        bits.push(1);
        pushBits(t, 4);
      }
      bits.push(0); // end of type tag list
      // Pad with 0x00 bytes for any constant value + filler
      while (bits.length % 8 !== 0) bits.push(0);
      const out = new Uint8Array(bits.length / 8 + 2);
      for (let i = 0; i < bits.length; i++) {
        out[i >>> 3]! |= bits[i]! << (7 - (i & 7));
      }
      out[out.length - 1] = 0x01;
      return wrapCborByteString(out);
    };

    const deepTags: number[] = [];
    for (let i = 0; i < 65; i++) deepTags.push(7, 5);
    deepTags.push(0);
    assert.throws(() => applyUplcParams(buildConstTypeProgram(deepTags), []), /Failed to apply UPLC parameters/);
    assert.throws(() => applyUplcParams(buildConstTypeProgram([5]), []), /Failed to apply UPLC parameters/);
    assert.throws(() => applyUplcParams(buildConstTypeProgram([6]), []), /Failed to apply UPLC parameters/);

    // Negative: typed applier arity & hex-length validation
    const wrongArityIndex: CvsBlueprintIndex = {
      plutusVersion: "v3",
      maxSizeBytes: bp.maxSizeBytes,
      validators: new Map([
        ["vault_mint.vault_mint", { ...bp.validators.get("vault_mint.vault_mint")!, parameterCount: 2 }],
        ["factory.factory_mint", { ...bp.validators.get("factory.factory_mint")!, parameterCount: 1 }],
        ["cip113_issuance.cip113_issuance", { ...bp.validators.get("cip113_issuance.cip113_issuance")!, parameterCount: 0 }],
      ]),
    };
    assert.throws(
      () => applyVaultMint(wrongArityIndex, { transactionId: "11".repeat(32), outputIndex: 0 }),
      /parameterCount=1/,
    );
    assert.throws(
      () => applyFactoryMint(wrongArityIndex, { transactionId: "11".repeat(32), outputIndex: 0 }, "33".repeat(28)),
      /parameterCount=2/,
    );
    assert.throws(() => applyCip113Issuance(wrongArityIndex, "aa".repeat(28)), /parameterCount=1/);

    assert.throws(
      () => applyVaultMint(bp, { transactionId: "11".repeat(31), outputIndex: 0 }),
      /must be 32 bytes/,
    );
    assert.throws(
      () => applyVaultMint(bp, { transactionId: "11".repeat(32), outputIndex: -1 }),
      /non-negative safe integer/,
    );
    assert.throws(
      () => applyFactoryMint(bp, { transactionId: "22".repeat(32), outputIndex: 0 }, "33".repeat(27)),
      /must be 28 bytes/,
    );
    assert.throws(() => applyCip113Issuance(bp, "aa".repeat(29)), /must be 28 bytes/);
  });

  it("matches Aiken `aiken/cbor.{serialise, deserialise}` byte-for-byte across all 8 datums, CIP-68, bignums, ValuationEnvelope & ALL 17 redeemers", () => {
    const H_VID = "aa".repeat(28);
    const H_FAC = "ff".repeat(28);
    const H_DOM = "01".repeat(32);
    const H_VKH = "0a".repeat(28);
    const H_SCR = "0b".repeat(28);
    const H_PLB = "c1".repeat(28);
    const H_PLG = "c2".repeat(28);
    const H_PP = "c3".repeat(28);
    const H_REG = "c4".repeat(28);
    const H_SP = "c5".repeat(28);
    const H_ISS = "c6".repeat(28);
    const H_XFR = "c7".repeat(28);
    const H_USDM = "d1".repeat(28);
    const H_ADP = "e2".repeat(28);
    const H_SLOT_1 = "a1".repeat(32);
    const H_SLOT_2 = "b2".repeat(32);
    const REF1 = { transactionId: "11".repeat(32), outputIndex: 0 };
    const REF2 = { transactionId: "22".repeat(32), outputIndex: 1 };
    const VK_ADDR = {
      paymentCredential: { type: "VerificationKey" as const, hash: H_VKH },
      stakeCredential: null,
    };
    const PLB_ADDR = {
      paymentCredential: { type: "Script" as const, hash: H_PLB },
      stakeCredential: {
        type: "Inline" as const,
        credential: { type: "VerificationKey" as const, hash: H_VKH },
      },
    };
    const CIP113 = {
      programmableLogicBase: H_PLB,
      programmableLogicGlobal: H_PLG,
      protocolParamsPolicy: H_PP,
      registryPolicy: H_REG,
    };
    const MODS = {
      stateGuard: "10".repeat(28),
      requestGuard: "11".repeat(28),
      claimScript: "12".repeat(28),
      configGuard: "13".repeat(28),
      metadataGuard: "14".repeat(28),
      lifecycleLogic: "15".repeat(28),
      adminLogic: "16".repeat(28),
      syncLogic: "17".repeat(28),
      batchLogic: "18".repeat(28),
      managedLogic: "19".repeat(28),
      epochLogic: "1a".repeat(28),
    };
    const TERMS: ConfigDatum["terms"] = {
      networkDomain: H_DOM,
      underlying: { kind: "NativeAsset", policy: H_USDM, name: "5553444d" },
      underlyingCip113: CIP113,
      shareProfile: {
        kind: "Cip113Programmable",
        label: "73765553444d",
        sharePolicy: H_SP,
        protocol: CIP113,
        issuanceLogic: H_ISS,
        transferValidator: H_XFR,
        thirdPartyValidator: null,
      },
      accountingProfile: {
        kind: "ManagedVault",
        valuationValidator: H_SCR,
        maxValuationAgeMs: 60_000n,
        maxNavDeviationBps: 250n,
        allowedAdapters: [H_ADP],
      },
      stakeRef: { type: "Inline", credential: { type: "Script", hash: H_VID } },
      virtualShares: 1000n,
      virtualAssets: 1n,
      maxBacking: 1_000_000_000n,
      fees: {
        entryBps: 50n,
        exitBps: 25n,
        managementBps: 100n,
        performanceBps: 1000n,
        feeRecipient: VK_ADDR,
      },
      settlers: {
        kind: "AllowlistedSettlers",
        allowed: [
          { kind: "Key", vkh: H_VKH },
          { kind: "WithdrawScript", scriptHash: H_SCR },
        ],
      },
      executionModes: 7,
      maxBatch: 8,
      maxRequestTtlMs: 86_400_000n,
      maxTxValidityMs: 600_000n,
      epochDrainTimeoutMs: 3_600_000n,
      minPartialRemainder: 100_000n,
      descriptorHash: H_DOM,
    };
    const GOV: ConfigDatum["governance"] = {
      admin: { kind: "Key", vkh: H_VKH },
      pauseAuthority: { kind: "CapabilityNft", policy: H_USDM, name: "5041555345" },
      manager: { kind: "WithdrawScript", scriptHash: H_SCR },
      metadataAuthority: null,
      timelockDelayMs: 172_800_000n,
      maxPauseDurationMs: 604_800_000n,
      minReserveTopupLovelace: 2_000_000n,
    };
    const PENDING = {
      proposedTerms: TERMS,
      proposedModules: MODS,
      proposedGovernance: GOV,
      executableAfter: 1_800_000_000_000n,
    };

    const config: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      factoryPolicy: H_FAC,
      seed: REF1,
      configVersion: 1n,
      terms: TERMS,
      modules: MODS,
      governance: GOV,
      pendingUpdate: PENDING,
      storageLovelace: 2_000_000n,
    };

    const state: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      configVersion: 1n,
      sequence: 42n,
      idleAssets: 5_000_000n,
      economicSupply: 4_900_000n,
      storageLovelace: 2_500_000n,
      health: { kind: "Closing", closeAfter: 999_000n, insolvent: true },
      pause: { flags: 5, expiresAt: 1_700_000_000_000n },
      fees: {
        owedFees: 12_345n,
        feeMgmtRem: 99n,
        lastFeeTimestamp: 1_699_000_000_000n,
        hwmNum: 105n,
        hwmDen: 100n,
      },
      managed: {
        strategyNonce: 7n,
        deployedValue: -50_000n,
        liabilities: 10_000n,
        navAnchorNum: 1n,
        navAnchorDen: 1000n,
        positionSlots: [
          {
            slotId: H_SLOT_1,
            adapterHash: H_ADP,
            deployedPrincipal: 500_000n,
            deadlinePosixMs: 900_000n,
          },
        ],
      },
      epoch: initialEpochState(),
    };

    const rec = {
      vaultId: H_VID,
      controller: { kind: "Key" as const, vkh: H_VKH },
      refundAddress: PLB_ADDR,
      deadlinePosixMs: 88_000n,
    };
    const req: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery: rec,
      economicBody: {
        configVersion: 1n,
        kind: "DepositExactGross",
        offered: 10_000_000n,
        minimumOutput: 9_000_000n,
        receiver: PLB_ADDR,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_000_000n,
        settlerFee: 500_000n,
        allowPartialFill: true,
        epochId: 3n,
      },
    };
    const claim: ClaimDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      requestRef: REF1,
      stateRef: REF2,
      asset: { kind: "Ada" },
      economicQuantity: 5_000_000n,
      receiver: VK_ADDR,
      carriedLovelace: 2_000_000n,
    };
    const reg: RegistryDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      factoryPolicy: H_FAC,
      admin: { kind: "Key", vkh: H_VKH },
      deployer: null,
      approvedTemplates: [{ templateVersion: 1n, modules: MODS, active: true }],
      metadataUri: "https://steer.finance/cvs-registry/" + "a".repeat(80),
    };
    const slot: PositionSlotDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: H_VID,
      slotId: H_SLOT_2,
      adapterHash: H_ADP,
      adapterState: pdConstr(0, [pdInt(99n)]),
    };
    const reqEsc: RequestEscrowDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      pairOutputIndex: 0,
      recovery: rec,
    };
    const claimEsc: ClaimEscrowDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claimOutputIndex: 2,
      requestRef: REF1,
    };
    const valEnv: ValuationEnvelope = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claims: [
        {
          kind: "AssetPrice",
          marketId: { kind: "Ada" },
          subjectAsset: { kind: "NativeAsset", policy: H_USDM, name: "5553444d" },
          denomAsset: { kind: "Ada" },
          validity: { validFrom: 1000n, validTo: 2000n },
          assertions: [
            { kind: "ConvertToShares", assetsIn: 100n, sharesOut: 99n },
            { kind: "PreviewRedeem", sharesIn: 50n, netOut: 49n },
          ],
        },
        {
          kind: "PortfolioNAV",
          vaultId: H_VID,
          denomAsset: { kind: "Ada" },
          basis: { kind: "EpochAttested", epochId: 4n, sealedSeq: 41n, strategyNonce: 7n },
          validity: { validFrom: 1000n, validTo: 2000n },
          grossAssets: 1000n,
          totalLiabilities: 100n,
          netEquity: 900n,
        },
      ],
      evidence: pdBytes("deadbeef"),
    };

    const assertGolden = <T>(
      name: keyof typeof AIKEN_GOLDEN_CBOR,
      val: T,
      enc: (v: T) => ReturnType<typeof encodeConfigDatum>,
      dec: (d: ReturnType<typeof decodePlutusData>) => T,
    ) => {
      const hex = encodePlutusDataHex(enc(val));
      assert.equal(hex, AIKEN_GOLDEN_CBOR[name], `CBOR mismatch vs Aiken for ${name}`);
      assert.deepEqual(dec(decodePlutusData(hexToBytes(hex))), val, `Round-trip mismatch for ${name}`);
    };

    // 8 Datums (Tags 0..7)
    assertGolden("config", config, encodeConfigDatum, decodeConfigDatum);
    assertGolden("state", state, encodeStateDatum, decodeStateDatum);
    assertGolden("request", req, encodeRequestDatum, decodeRequestDatum);
    assertGolden("claim", claim, encodeClaimDatum, decodeClaimDatum);
    assertGolden("registry", reg, encodeRegistryDatum, decodeRegistryDatum);
    assertGolden("positionSlot", slot, encodePositionSlotDatum, decodePositionSlotDatum);
    assertGolden("requestEscrow", reqEsc, encodeRequestEscrowDatum, decodeRequestEscrowDatum);
    assertGolden("claimEscrow", claimEsc, encodeClaimEscrowDatum, decodeClaimEscrowDatum);

    // CIP-68 (100) Metadata (Ada + extraEntries, and NativeAsset + factoryPolicy)
    assertGolden(
      "cip68Ada",
      {
        name: "Steer ADA Vault",
        ticker: "svADA",
        decimals: 6,
        description: "CVS-3 ADA Vault",
        logo: "ipfs://QmAdaLogo",
        image: "ipfs://QmAdaLogo",
        url: "https://steer.finance",
        vaultId: H_VID,
        underlying: { kind: "Ada" as const },
        factoryPolicy: null,
        extra: pdConstr(0, []),
        extraEntries: [["curator", pdBytes(utf8ToBytes("Steer"))]] as const,
      },
      encodeCip68MetadataDatum,
      decodeCip68MetadataDatum,
    );
    assertGolden(
      "cip68Native",
      {
        name: "Steer USDM Vault",
        ticker: "svUSDM",
        decimals: 6,
        description: "CVS-3 USDM Vault",
        logo: "ipfs://QmUsdmLogo",
        vaultId: H_VID,
        underlying: { kind: "NativeAsset" as const, policy: H_USDM, name: "5553444d" },
        factoryPolicy: H_FAC,
        extra: pdConstr(0, []),
      },
      encodeCip68MetadataDatum,
      decodeCip68MetadataDatum,
    );

    // #6.2 / #6.3 128-bit bignums + 64-bit major 0/1 boundaries
    const bigInts = [
      UQTY_MAX,
      -UQTY_MAX,
      1n << 64n,
      -(1n << 64n) - 1n,
      (1n << 64n) - 1n,
      -(1n << 64n),
    ];
    const bigPd = pdList(bigInts.map(pdInt));
    const bigHex = encodePlutusDataHex(bigPd);
    assert.equal(bigHex, AIKEN_GOLDEN_CBOR.bignumList);
    assert.deepEqual(decodePlutusData(hexToBytes(bigHex)), bigPd);

    // ValuationEnvelope
    assertGolden("valuationEnvelope", valEnv, encodeValuationEnvelope, decodeValuationEnvelope);

    // All 7 Logic Redeemers
    assertGolden(
      "initVaultRedeemer",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        seed: REF1,
        configOutput: 0,
        stateOutput: 1,
        metadataOutput: 2,
        custodyOutput: 3,
      },
      encodeInitVaultRedeemer,
      decodeInitVaultRedeemer,
    );
    assertGolden(
      "syncLogicRedeemer",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF1,
        stateOutput: 0,
        receiverOutput: 1,
        op: { kind: "Deposit", grossAssets: 1_000_000n, minShares: 900_000n },
      },
      encodeSyncLogicRedeemer,
      decodeSyncLogicRedeemer,
    );
    assertGolden(
      "batchLogicRedeemer",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF1,
        stateOutput: 0,
        entries: [{ requestRef: REF2, outputIndex: 1, remainderOutput: 2, topupLovelace: 0n }],
        settlerRewardOutput: 3,
      },
      encodeBatchLogicRedeemer,
      decodeBatchLogicRedeemer,
    );
    assertGolden(
      "adminLogicRedeemer",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF1,
        stateOutput: 0,
        action: {
          kind: "CollectFees",
          claim: { kind: "ClaimFeeShares", amount: 250_000n, feeOutput: 1 },
        },
      },
      encodeAdminLogicRedeemer,
      decodeAdminLogicRedeemer,
    );
    assertGolden(
      "lifecycleLogicRedeemer",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF1,
        stateOutput: null,
        action: { kind: "FinalizeClose", sweepOutput: 0 },
      },
      encodeLifecycleLogicRedeemer,
      decodeLifecycleLogicRedeemer,
    );
    assertGolden(
      "managedLogicRedeemer",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF1,
        stateOutput: 0,
        action: {
          kind: "Unwind",
          adapterHash: H_ADP,
          returnedAssets: 500_000n,
          closedSlotId: H_SLOT_1,
          newOrUpdatedSlot: null,
        },
      },
      encodeManagedLogicRedeemer,
      decodeManagedLogicRedeemer,
    );
    assertGolden(
      "epochLogicRedeemer",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: H_VID,
        stateInputRef: REF1,
        stateOutput: 0,
        action: {
          kind: "LockEpochReady",
          exitLiquidity: 10_000_000n,
          fillNum: 3n,
          fillDen: 4n,
        },
      },
      encodeEpochLogicRedeemer,
      decodeEpochLogicRedeemer,
    );

    // Remaining 10 Redeemers (every single variant!)
    assertGolden("guardDelegate", { kind: "DelegateToLogic", logicScript: H_SCR }, encodeGuardRedeemer, decodeGuardRedeemer);
    assertGolden("guardCancel", { kind: "CancelRequest", refundOutput: 1 }, encodeGuardRedeemer, decodeGuardRedeemer);
    assertGolden("guardExpiry", { kind: "ExpiryRefund", refundOutput: 2 }, encodeGuardRedeemer, decodeGuardRedeemer);
    assertGolden("reqWithdrawRec", { kind: "RecoveryConservation" }, encodeRequestWithdrawRedeemer, decodeRequestWithdrawRedeemer);
    assertGolden("reqWithdrawSettle", { kind: "SettlementConservation", batchLogic: H_SCR }, encodeRequestWithdrawRedeemer, decodeRequestWithdrawRedeemer);
    assertGolden(
      "vaultMintInit",
      { kind: "InitializeVaultMint", configOutput: 0, stateOutput: 1, metadataOutput: 2 },
      encodeVaultMintRedeemer,
      decodeVaultMintRedeemer,
    );
    assertGolden("vaultMintSupply", { kind: "DelegateSupplyUpdate", stateInputRef: REF1 }, encodeVaultMintRedeemer, decodeVaultMintRedeemer);
    assertGolden("vaultMintBurn", { kind: "BurnTerminalBeacons", stateInputRef: REF2 }, encodeVaultMintRedeemer, decodeVaultMintRedeemer);
    assertGolden("vaultWithdraw", { stateInputRef: REF1 }, encodeVaultWithdrawRedeemer, decodeVaultWithdrawRedeemer);
    assertGolden("vaultPublish", {}, () => encodeVaultPublishRedeemer(), decodeVaultPublishRedeemer);
    assertGolden("factoryMintInit", { kind: "InitRegistry", registryOutput: 0 }, encodeFactoryMintRedeemer, decodeFactoryMintRedeemer);
    assertGolden(
      "factoryMintReg",
      { kind: "RegisterVault", vaultId: H_VID, templateVersion: 2n, configOutput: 1 },
      encodeFactoryMintRedeemer,
      decodeFactoryMintRedeemer,
    );
    assertGolden("factoryMintBurn", { kind: "BurnVaultBeacon", vaultId: H_VID }, encodeFactoryMintRedeemer, decodeFactoryMintRedeemer);
    assertGolden("regSpendTemplates", { kind: "UpdateTemplates", registryOutput: 0 }, encodeRegistrySpendRedeemer, decodeRegistrySpendRedeemer);
    assertGolden("regSpendAdmin", { kind: "RotateAdmin", registryOutput: 1 }, encodeRegistrySpendRedeemer, decodeRegistrySpendRedeemer);
    assertGolden("regSpendDeployer", { kind: "RotateDeployer", registryOutput: 2 }, encodeRegistrySpendRedeemer, decodeRegistrySpendRedeemer);
    assertGolden(
      "claimLogic",
      {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        entries: [{ claimRef: REF1, receiverOutput: 0, topupLovelace: 100_000n }],
      },
      encodeClaimLogicRedeemer,
      decodeClaimLogicRedeemer,
    );
    assertGolden(
      "configPropose",
      { kind: "ProposeUpdate", update: PENDING, configOutput: 0, addedStorageLovelace: 500_000n },
      encodeConfigAction,
      decodeConfigAction,
    );
    assertGolden("configCancel", { kind: "CancelUpdate", configOutput: 0 }, encodeConfigAction, decodeConfigAction);
    assertGolden("configDelegateExec", { kind: "DelegateExecuteUpdate", stateInputRef: REF1 }, encodeConfigAction, decodeConfigAction);
    assertGolden("configBurnClose", { kind: "ConfigBurnOnClose", stateInputRef: REF2 }, encodeConfigAction, decodeConfigAction);
    assertGolden("metaUpdate", { kind: "UpdateMetadata", metadataOutput: 0 }, encodeMetadataAction, decodeMetadataAction);
    assertGolden("metaBurnClose", { kind: "MetadataBurnOnClose", stateInputRef: REF1 }, encodeMetadataAction, decodeMetadataAction);
  });
});
