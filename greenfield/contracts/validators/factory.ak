/// Per-protocol / curator Factory & Registry validators (`CVS-ECOSYSTEM §2`).
/// - `factory_mint(factory_seed, registry_guard_hash)`: one-shot `InitRegistry`, contention-free `RegisterVault`, and terminal `BurnVaultBeacon`.
/// - `registry_guard`: global unparameterized spend guard for `RegistryDatum` (`UpdateTemplates`, `RotateAdmin`, `RotateDeployer`).

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use cvs/auth
use cvs/config
use cvs/constants
use cvs/types.{
  ApprovedTemplate, BurnVaultBeacon, ConfigDatum, FactoryMintRedeemer,
  InitRegistry, RegisterVault, RegistryDatum, RegistrySpendRedeemer,
  RotateAdmin, RotateDeployer, UpdateTemplates, tag_registry_datum,
  unwrap_tagged,
}

fn valid_templates(templates: List<ApprovedTemplate>) -> Bool {
  let n = list.length(templates)
  let versions = list.map(templates, fn(t) { t.template_version })
  let unique_versions = list.length(list.unique(versions)) == n
  and {
    n >= 1 && n <= constants.max_approved_templates,
    unique_versions,
    list.all(
      templates,
      fn(t) { t.template_version >= 0 && config.valid_module_set(t.modules) },
    ),
  }
}

validator factory_mint(
  factory_seed: OutputReference,
  registry_guard_hash: ByteArray,
) {
  mint(redeemer: FactoryMintRedeemer, factory_policy: PolicyId, tx: Transaction) {
    let minted = dict.to_pairs(assets.tokens(tx.mint, factory_policy))
    when redeemer is {
      InitRegistry { registry_output } -> {
        expect list.any(tx.inputs, fn(i) { i.output_reference == factory_seed })
        expect minted == [Pair(constants.token_registry, 1)]
        let out = auth.output_at(tx, registry_output)
        expect out.address.payment_credential == Script(registry_guard_hash)
        expect auth.valid_cvs_address(out.address)
        expect out.reference_script == None
        expect
          assets.without_lovelace(out.value) == assets.from_asset(
            factory_policy,
            constants.token_registry,
            1,
          )
        expect InlineDatum(raw) = out.datum
        expect RegistryDatum {
          magic,
          wire_version,
          factory_policy: fp,
          admin,
          deployer,
          approved_templates,
          metadata_uri,
        }: RegistryDatum = unwrap_tagged(raw, tag_registry_datum)
        and {
          magic == constants.magic,
          wire_version == constants.wire_version,
          fp == factory_policy,
          config.valid_role_auth(admin),
          config.valid_opt_role(deployer),
          valid_templates(approved_templates),
          list.any(approved_templates, fn(t) { t.active }),
          bytearray.length(metadata_uri) <= 1024,
        }
      }

      RegisterVault { vault_id, template_version, config_output } -> {
        expect auth.valid_hash28(vault_id)
        expect vault_id != constants.token_registry
        expect minted == [Pair(vault_id, 1)]
        // Read-only reference input for zero deployment contention (+ PV10 overlap guard)!
        expect
          !list.any(
            tx.inputs,
            fn(i) {
              assets.quantity_of(
                i.output.value,
                factory_policy,
                constants.token_registry,
              ) == 1
            },
          )
        expect [reg_in] =
          list.filter(
            tx.reference_inputs,
            fn(i) {
              assets.quantity_of(
                i.output.value,
                factory_policy,
                constants.token_registry,
              ) == 1
            },
          )
        expect reg_in.output.address.payment_credential == Script(
          registry_guard_hash,
        )
        expect InlineDatum(reg_raw) = reg_in.output.datum
        expect RegistryDatum {
          magic,
          wire_version,
          factory_policy: reg_fp,
          deployer,
          approved_templates,
          ..
        }: RegistryDatum = unwrap_tagged(reg_raw, tag_registry_datum)
        expect magic == constants.magic && wire_version == constants.wire_version && reg_fp == factory_policy
        // Anti-spoofing deployer authorization (if curated registry)
        let deployer_ok =
          when deployer is {
            None -> True
            Some(auth_role) -> auth.satisfies_role(auth_role, tx)
          }
        expect deployer_ok
        // Active approved template lookup
        expect Some(tmpl) =
          list.find(
            approved_templates,
            fn(t) { t.template_version == template_version },
          )
        expect tmpl.active
        // Atomic genesis binding: +1 (vault_id, "CONFIG") & +1 (vault_id, "STATE") + config_guard.withdraw(InitVaultRedeemer)
        expect
          assets.quantity_of(tx.mint, vault_id, constants.token_config) == 1
        expect
          assets.quantity_of(tx.mint, vault_id, constants.token_state) == 1
        let raw_init =
          auth.withdraw_zero_redeemer(tx, tmpl.modules.config_guard)
        let Pair(r_tag, r_fields) = builtin.un_constr_data(raw_init)
        expect r_tag == 0
        expect [m_d, v_d, vid_d, _seed_d, cfg_d, ..] = r_fields
        let magic_d: Data = constants.magic
        let ver_d: Data = constants.wire_version
        let vid_exp: Data = vault_id
        let cfg_exp: Data = config_output
        expect and {
          m_d == magic_d,
          v_d == ver_d,
          vid_d == vid_exp,
          cfg_d == cfg_exp,
        }
        // Verify ConfigDatum output carries both beacons & matches template.modules
        let cfg_out = auth.output_at(tx, config_output)
        expect
          cfg_out.address.payment_credential == Script(
            tmpl.modules.config_guard,
          )
        expect auth.valid_cvs_address(cfg_out.address)
        expect cfg_out.reference_script == None
        expect
          assets.quantity_of(cfg_out.value, vault_id, constants.token_config) == 1
        expect assets.quantity_of(cfg_out.value, factory_policy, vault_id) == 1
        expect InlineDatum(cfg_raw) = cfg_out.datum
        expect ConfigDatum {
          magic: cm,
          wire_version: cv,
          vault_id: cvid,
          factory_policy: cfp,
          modules: cmods,
          ..
        }: ConfigDatum = cfg_raw
        let tmpl_mods_d: Data = tmpl.modules
        and {
          cm == constants.magic,
          cv == constants.wire_version,
          cvid == vault_id,
          cfp == Some(factory_policy),
          cmods == tmpl_mods_d,
        }
      }

      BurnVaultBeacon { vault_id } ->
        and {
          auth.valid_hash28(vault_id),
          minted == [Pair(vault_id, -1)],
          assets.quantity_of(tx.mint, vault_id, constants.token_state) == -1,
          assets.quantity_of(tx.mint, vault_id, constants.token_config) == -1,
        }
    }
  }

  else(_) {
    fail
  }
}

validator registry_guard {
  spend(
    _datum: Option<Data>,
    redeemer: RegistrySpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let own_in = auth.find_input(tx, own_ref)
    expect Script(_own_hash) = own_in.output.address.payment_credential
    expect InlineDatum(raw) = own_in.output.datum
    expect old_reg: RegistryDatum = unwrap_tagged(raw, tag_registry_datum)
    let RegistryDatum {
      magic,
      wire_version,
      factory_policy,
      admin,
      deployer,
      approved_templates,
      metadata_uri,
    } = old_reg
    expect magic == constants.magic && wire_version == constants.wire_version
    expect
      assets.quantity_of(
        own_in.output.value,
        factory_policy,
        constants.token_registry,
      ) == 1
    expect auth.satisfies_role(admin, tx)
    expect dict.is_empty(assets.tokens(tx.mint, factory_policy))
    let out_ix =
      when redeemer is {
        UpdateTemplates { registry_output } -> registry_output
        RotateAdmin { registry_output } -> registry_output
        RotateDeployer { registry_output } -> registry_output
      }
    let out = auth.output_at(tx, out_ix)
    expect out.address == own_in.output.address
    expect out.reference_script == None
    expect
      assets.without_lovelace(out.value) == assets.from_asset(
        factory_policy,
        constants.token_registry,
        1,
      )
    expect InlineDatum(new_raw) = out.datum
    expect RegistryDatum {
      magic: nm,
      wire_version: nv,
      factory_policy: nfp,
      admin: nadmin,
      deployer: ndeployer,
      approved_templates: ntemplates,
      metadata_uri: nuri,
    }: RegistryDatum = unwrap_tagged(new_raw, tag_registry_datum)
    expect nm == constants.magic && nv == constants.wire_version && nfp == factory_policy
    when redeemer is {
      UpdateTemplates { .. } ->
        and {
          nadmin == admin,
          ndeployer == deployer,
          valid_templates(ntemplates),
          bytearray.length(nuri) <= 1024,
        }
      RotateAdmin { .. } ->
        and {
          config.valid_role_auth(nadmin),
          ndeployer == deployer,
          ntemplates == approved_templates,
          nuri == metadata_uri,
        }
      RotateDeployer { .. } ->
        and {
          nadmin == admin,
          config.valid_opt_role(ndeployer),
          ntemplates == approved_templates,
          nuri == metadata_uri,
        }
    }
  }

  else(_) {
    fail
  }
}
