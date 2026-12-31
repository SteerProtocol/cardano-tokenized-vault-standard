/// Global unparameterized multi-purpose Config & Genesis Guard (`spend` + `withdraw` + `publish { False }`)
/// (`CVS-CORE §2.4, §7.2`).
/// - `spend`: timelocked `ProposeUpdate`, `CancelUpdate`, 1-to-1 bound `DelegateExecuteUpdate`
///   (bound to `modules.lifecycle_logic` Tag `0`), and terminal `ConfigBurnOnClose`.
/// - `withdraw(InitVaultRedeemer)`: canonical vault genesis validator sharing `config.valid_config_bundle`
///   with `ProposeUpdate` so ZERO validation code is duplicated across scripts!

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Address, Credential, Inline, Script}
use cardano/assets
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use cvs/auth
use cvs/cip68
use cvs/config
use cvs/constants
use cvs/custody
use cvs/math
use cvs/types.{
  CancelUpdate, Cip113Programmable, Cip68Default, ConfigAction,
  ConfigBurnOnClose, ConfigDatum, DelegateExecuteUpdate, DirectCustody,
  FeeState, Healthy, InitVaultRedeemer, ManagedState, ManagedVault,
  ProposeUpdate, decode_governance, decode_modules, decode_terms,
  initial_epoch_state,
}

validator config_guard {
  spend(
    _datum: Option<Data>,
    redeemer: ConfigAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let own_in = auth.find_input(tx, own_ref)
    expect Script(own_hash) = own_in.output.address.payment_credential
    expect InlineDatum(raw) = own_in.output.datum
    let cfg = auth.decode_config_datum(raw)
    let ConfigDatum {
      vault_id,
      terms: terms_raw,
      modules: modules_raw,
      governance: gov_raw,
      pending_update,
      storage_lovelace,
      ..
    } = cfg
    let modules = decode_modules(modules_raw)
    let governance = decode_governance(gov_raw)
    let terms = decode_terms(terms_raw)
    expect
      assets.quantity_of(own_in.output.value, vault_id, constants.token_config) == 1
    expect modules.config_guard == own_hash
    when redeemer is {
      ProposeUpdate { update, config_output, added_storage_lovelace } -> {
        expect Some(admin_auth) = governance.admin
        expect auth.satisfies_role(admin_auth, tx)
        expect Some(tx_upper) = auth.tx_upper_bound(tx)
        expect update.executable_after >= tx_upper + governance.timelock_delay_ms
        expect update.executable_after <= constants.posix_ms_max
        expect added_storage_lovelace >= 0
        let new_storage = storage_lovelace + added_storage_lovelace
        expect math.valid_uqty(new_storage)
        let prop_terms = decode_terms(update.proposed_terms)
        let prop_mods = decode_modules(update.proposed_modules)
        let prop_gov = decode_governance(update.proposed_governance)
        expect
          config.valid_config_bundle(
            vault_id,
            cfg.factory_policy,
            prop_terms,
            prop_mods,
            prop_gov,
          )
        expect
          config.immutable_fields_preserved(terms, prop_terms, modules, prop_mods)
        expect custody.zero_vault_mint(tx, vault_id, terms.share_profile)
        let out = auth.output_at(tx, config_output)
        let update_d: Data = update
        let expected_datum: ConfigDatum =
          ConfigDatum {
            ..cfg,
            pending_update: Some(update_d),
            storage_lovelace: new_storage,
          }
        let expected_d: Data = expected_datum
        and {
          out.address == own_in.output.address,
          out.reference_script == None,
          out.value == assets.add(
            own_in.output.value,
            "",
            "",
            added_storage_lovelace,
          ),
          out.datum == InlineDatum(expected_d),
        }
      }

      CancelUpdate { config_output } -> {
        expect Some(admin_auth) = governance.admin
        expect auth.satisfies_role(admin_auth, tx)
        expect pending_update != None
        expect custody.zero_vault_mint(tx, vault_id, terms.share_profile)
        let out = auth.output_at(tx, config_output)
        let expected_datum: ConfigDatum =
          ConfigDatum { ..cfg, pending_update: None }
        let expected_d: Data = expected_datum
        and {
          out.address == own_in.output.address,
          out.reference_script == None,
          out.value == own_in.output.value,
          out.datum == InlineDatum(expected_d),
        }
      }

      DelegateExecuteUpdate { state_input_ref } -> {
        // Strict 1-to-1 binding to `lifecycle_logic::ExecuteUpdate` (Tag 0) matching `(vault_id, state_input_ref, own_ref)`!
        let raw_lc = auth.withdraw_zero_redeemer(tx, modules.lifecycle_logic)
        let Pair(r_tag, r_fields) = builtin.un_constr_data(raw_lc)
        expect r_tag == 0
        expect [m_d, v_d, vid_d, sref_d, _sout_d, act_d] = r_fields
        let magic_d: Data = constants.magic
        let ver_d: Data = constants.wire_version
        let vid_exp: Data = vault_id
        let sref_exp: Data = state_input_ref
        let own_ref_exp: Data = own_ref
        let Pair(act_tag, act_fields) = builtin.un_constr_data(act_d)
        expect [cfg_ref_d, _cfg_out_d] = act_fields
        and {
          m_d == magic_d,
          v_d == ver_d,
          vid_d == vid_exp,
          sref_d == sref_exp,
          act_tag == 0,
          cfg_ref_d == own_ref_exp,
        }
      }

      ConfigBurnOnClose { state_input_ref } -> {
        let state_in = auth.find_input(tx, state_input_ref)
        and {
          assets.quantity_of(
            state_in.output.value,
            vault_id,
            constants.token_state,
          ) == 1,
          assets.quantity_of(tx.mint, vault_id, constants.token_state) == -1,
          assets.quantity_of(tx.mint, vault_id, constants.token_config) == -1,
        }
      }
    }
  }

  /// Canonical vault genesis validator (`InitVaultRedeemer`, withdraw-zero).
  withdraw(
    redeemer: InitVaultRedeemer,
    account: Credential,
    tx: Transaction,
  ) {
    expect Script(own_hash) = account
    expect redeemer.magic == constants.magic
    expect redeemer.wire_version == constants.wire_version
    let vault_id = redeemer.vault_id
    let seed = redeemer.seed
    let config_output = redeemer.config_output
    let state_output = redeemer.state_output
    let metadata_output = redeemer.metadata_output
    let custody_output = redeemer.custody_output
    expect list.any(tx.inputs, fn(i) { i.output_reference == seed })
    expect state_output != config_output
    let extra_indices =
      list.concat(
        when metadata_output is {
          Some(m) -> [m]
          None -> []
        },
        when custody_output is {
          Some(c) -> [c]
          None -> []
        },
      )
    let all_indices = [state_output, config_output, ..extra_indices]
    expect list.length(list.unique(all_indices)) == list.length(all_indices)
    let cfg_out = auth.output_at(tx, config_output)
    expect InlineDatum(cfg_raw) = cfg_out.datum
    let cfg = auth.decode_config_datum(cfg_raw)
    let terms = decode_terms(cfg.terms)
    let modules = decode_modules(cfg.modules)
    let governance = decode_governance(cfg.governance)
    expect cfg.vault_id == vault_id && cfg.seed == seed
    expect cfg.config_version == 1 && cfg.pending_update == None
    expect math.valid_uqty_pos(cfg.storage_lovelace)
    expect modules.config_guard == own_hash
    expect
      config.valid_config_bundle(
        vault_id,
        cfg.factory_policy,
        terms,
        modules,
        governance,
      )
    expect cfg_out.address.payment_credential == Script(own_hash)
    expect auth.valid_cvs_address(cfg_out.address)
    expect cfg_out.reference_script == None
    expect assets.lovelace_of(cfg_out.value) == cfg.storage_lovelace
    let expected_cfg_tokens =
      when cfg.factory_policy is {
        None -> assets.from_asset(vault_id, constants.token_config, 1)
        Some(fp) -> {
          expect auth.valid_hash28(fp)
          expect assets.quantity_of(tx.mint, fp, vault_id) == 1
          assets.add(
            assets.from_asset(vault_id, constants.token_config, 1),
            fp,
            vault_id,
            1,
          )
        }
      }
    expect assets.without_lovelace(cfg_out.value) == expected_cfg_tokens
    expect assets.quantity_of(tx.mint, vault_id, constants.token_config) == 1
    expect assets.quantity_of(tx.mint, vault_id, constants.token_state) == 1
    expect
      when terms.share_profile is {
        Cip68Default { .. } -> True
        Cip113Programmable { share_policy, .. } ->
          dict.is_empty(assets.tokens(tx.mint, share_policy))
      }
    let st_out = auth.output_at(tx, state_output)
    expect st_out.address == config.expected_state_address(modules, terms)
    let st = auth.decode_state_output(st_out, vault_id)
    expect st.config_version == 1 && st.sequence == 0 && st.idle_assets == 0 && st.economic_supply == 0
    expect math.valid_uqty_pos(st.storage_lovelace)
    expect st.health == Healthy && st.pause == None
    expect
      custody.verify_state_physical_custody(
        st_out,
        vault_id,
        terms.underlying,
        terms.underlying_cip113,
        terms.accounting_profile == DirectCustody,
        0,
        st.storage_lovelace,
      )
    expect
      custody.without_underlying_and_ada(st_out.value, terms.underlying) == assets.from_asset(
        vault_id,
        constants.token_state,
        1,
      )
    expect
      if config.any_fees_configured(terms.fees) {
        expect Some(FeeState {
          owed_fees,
          fee_mgmt_rem,
          last_fee_timestamp,
          hwm_num,
          hwm_den,
        }) = st.fees
        let ts_ok =
          if terms.fees.management_bps > 0 || terms.fees.performance_bps > 0 {
            expect Some(l) = auth.tx_lower_bound(tx)
            l >= 0 && l <= constants.posix_ms_max && last_fee_timestamp == l
          } else {
            last_fee_timestamp == 0
          }
        owed_fees == 0 && fee_mgmt_rem == 0 && ts_ok && hwm_num == terms.virtual_assets && hwm_den == terms.virtual_shares
      } else {
        st.fees == None
      }
    expect
      when terms.accounting_profile is {
        DirectCustody -> st.managed == None
        ManagedVault { .. } ->
          st.managed == Some(
            ManagedState {
              strategy_nonce: 0,
              deployed_value: 0,
              liabilities: 0,
              nav_anchor_num: terms.virtual_assets,
              nav_anchor_den: terms.virtual_shares,
              position_slots: [],
            },
          )
      }
    let init_ep_d: Data = initial_epoch_state()
    expect
      when modules.epoch_logic is {
        None -> st.epoch == None
        Some(_) -> st.epoch == Some(init_ep_d)
      }
    expect
      when metadata_output is {
        None ->
          when terms.share_profile is {
            Cip68Default { .. } -> False
            Cip113Programmable { .. } -> True
          }
        Some(m_ix) -> {
          let m_out = auth.output_at(tx, m_ix)
          let r_name = custody.ref_nft_name(terms.share_profile)
          let m_map = cip68.decode_cip68_map(m_out)
          and {
            m_out.address.payment_credential == Script(modules.metadata_guard),
            auth.valid_cvs_address(m_out.address),
            m_out.reference_script == None,
            assets.without_lovelace(m_out.value) == assets.from_asset(
              vault_id,
              r_name,
              1,
            ),
            assets.quantity_of(tx.mint, vault_id, r_name) == 1,
            cip68.valid_cip68_genesis_map(
              m_map,
              vault_id,
              terms.underlying,
              cfg.factory_policy,
            ),
          }
        }
      }
    when terms.underlying_cip113 is {
      None -> custody_output == None
      Some(u_ref) -> {
        expect Some(c_ix) = custody_output
        let c_out = auth.output_at(tx, c_ix)
        and {
          c_out.address == Address {
            payment_credential: Script(u_ref.programmable_logic_base),
            stake_credential: Some(Inline(Script(vault_id))),
          },
          c_out.reference_script == None,
          assets.without_lovelace(c_out.value) == assets.zero,
        }
      }
    }
  }

  /// Conway anti-poisoning publish guard: permanently blocks deregistration & delegation.
  publish(_redeemer: Data, _certificate: Certificate, _tx: Transaction) {
    False
  }

  else(_) {
    fail
  }
}
