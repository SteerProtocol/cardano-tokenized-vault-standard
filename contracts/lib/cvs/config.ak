/// Canonical `VaultTerms`, `ModuleSet`, `GovernanceConfig`, immutable-field,
/// and factory-template validation shared by `config_guard`, `lifecycle_logic`,
/// `admin_logic`, `sync_logic`, `batch_logic`, and `factory` (`CVS-CORE §2.4, §7.2, §8`).

use aiken/builtin
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script}
use cardano/assets as cardano_assets
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Transaction}
use cvs/auth
use cvs/cip113
use cvs/cip68
use cvs/constants
use cvs/math
use cvs/types.{
  Ada, AllowlistedSettlers, Asset, CapabilityNft, Cip113Programmable,
  Cip113ProtocolRef, Cip68Default, DirectCustody, FeeSchedule, GovernanceConfig,
  Key, ManagedVault, ModuleSet, NativeAsset, OpenAnySettler, RoleAuth,
  SettlerPolicy, ShareTokenProfile, VaultTerms, WithdrawScript, decode_settlers,
  tag_registry_datum,
}

pub fn expected_state_address(
  modules: ModuleSet,
  terms: VaultTerms,
) -> Address {
  Address {
    payment_credential: Script(modules.state_guard),
    stake_credential: terms.stake_ref,
  }
}

pub fn valid_asset(a: Asset) -> Bool {
  when a is {
    Ada -> True
    NativeAsset { policy, name } ->
      auth.valid_hash28(policy) && bytearray.length(name) <= 32
  }
}

pub fn valid_role_auth(r: RoleAuth) -> Bool {
  when r is {
    Key { vkh } -> auth.valid_hash28(vkh)
    WithdrawScript { script_hash } -> auth.valid_hash28(script_hash)
    CapabilityNft { policy, name } ->
      auth.valid_hash28(policy) && bytearray.length(name) <= 32
  }
}

pub fn valid_opt_role(opt: Option<RoleAuth>) -> Bool {
  when opt is {
    None -> True
    Some(r) -> valid_role_auth(r)
  }
}

pub fn valid_cip113_ref(p: Cip113ProtocolRef) -> Bool {
  and {
    auth.valid_hash28(p.programmable_logic_base),
    auth.valid_hash28(p.programmable_logic_global),
    auth.valid_hash28(p.protocol_params_policy),
    auth.valid_hash28(p.registry_policy),
  }
}

pub fn valid_opt_hash28(opt: Option<ByteArray>) -> Bool {
  when opt is {
    None -> True
    Some(h) -> auth.valid_hash28(h)
  }
}

pub fn valid_module_set(m: ModuleSet) -> Bool {
  and {
    auth.valid_hash28(m.state_guard),
    auth.valid_hash28(m.request_guard),
    valid_opt_hash28(m.claim_script),
    auth.valid_hash28(m.config_guard),
    auth.valid_hash28(m.metadata_guard),
    auth.valid_hash28(m.lifecycle_logic),
    auth.valid_hash28(m.admin_logic),
    valid_opt_hash28(m.sync_logic),
    valid_opt_hash28(m.batch_logic),
    valid_opt_hash28(m.managed_logic),
    valid_opt_hash28(m.epoch_logic),
  }
}

pub fn valid_share_profile(sp: ShareTokenProfile) -> Bool {
  when sp is {
    Cip68Default { label } -> cip68.valid_share_label(label)
    Cip113Programmable {
      label,
      share_policy,
      protocol,
      issuance_logic,
      transfer_validator,
      third_party_validator,
    } ->
      and {
        cip68.valid_share_label(label),
        auth.valid_hash28(share_policy),
        valid_cip113_ref(protocol),
        auth.valid_hash28(issuance_logic),
        auth.valid_hash28(transfer_validator),
        valid_opt_hash28(third_party_validator),
      }
  }
}

pub fn valid_fee_schedule(f: FeeSchedule) -> Bool {
  and {
    f.entry_bps >= 0 && f.entry_bps <= constants.max_entry_exit_bps,
    f.exit_bps >= 0 && f.exit_bps <= constants.max_entry_exit_bps,
    f.management_bps >= 0 && f.management_bps <= constants.max_mgmt_bps,
    f.performance_bps >= 0 && f.performance_bps <= constants.max_perf_bps,
    auth.valid_cvs_address(f.fee_recipient),
  }
}

pub fn any_fees_configured(f: FeeSchedule) -> Bool {
  f.entry_bps > 0 || f.exit_bps > 0 || f.management_bps > 0 || f.performance_bps > 0
}

pub fn valid_settler_policy(s: SettlerPolicy) -> Bool {
  when s is {
    OpenAnySettler -> True
    AllowlistedSettlers { allowed } -> {
      let n = list.length(allowed)
      and {
        n >= 1 && n <= constants.max_allowlist_entries,
        list.length(list.unique(allowed)) == n,
        list.all(allowed, valid_role_auth),
      }
    }
  }
}

pub fn valid_governance(g: GovernanceConfig) -> Bool {
  and {
    valid_opt_role(g.admin),
    valid_opt_role(g.pause_authority),
    valid_opt_role(g.manager),
    valid_opt_role(g.metadata_authority),
    g.timelock_delay_ms >= 0 && g.timelock_delay_ms <= constants.posix_ms_max,
    g.max_pause_duration_ms >= 0 && g.max_pause_duration_ms <= constants.posix_ms_max,
    g.pause_authority == None || g.max_pause_duration_ms > 0,
    math.valid_uqty_pos(g.min_reserve_topup_lovelace),
  }
}

/// Complete normative validation of `(VaultTerms, ModuleSet, GovernanceConfig)` (`CVS-CORE §2.4, §8`).
/// Enforces all 6 pairwise policy separations across `{vault_id, underlying?, share_policy?, factory_policy?}`,
/// CIP-113 `fee_recipient` validity, exact `hash32` `network_domain`, and canonical `wire.cddl` domain bounds.
pub fn valid_config_bundle(
  vault_id: PolicyId,
  factory_policy: Option<PolicyId>,
  terms: VaultTerms,
  modules: ModuleSet,
  gov: GovernanceConfig,
) -> Bool {
  let stake_ok =
    when terms.stake_ref is {
      None -> True
      Some(Inline(_)) -> True
      _ -> False
    }
  let cip113_u_ok =
    when terms.underlying_cip113 is {
      None -> True
      Some(proto) ->
        when terms.underlying is {
          NativeAsset { .. } ->
            valid_cip113_ref(proto) && cip113.valid_cip113_recipient(
              terms.fees.fee_recipient,
              proto.programmable_logic_base,
              vault_id,
            )
          Ada -> False
        }
    }
  let share_cip113_fee_ok =
    when terms.share_profile is {
      Cip68Default { .. } -> True
      Cip113Programmable { share_policy, protocol, .. } ->
        and {
          share_policy != vault_id,
          when factory_policy is {
            None -> True
            Some(fp) -> share_policy != fp
          },
          cip113.valid_cip113_recipient(
            terms.fees.fee_recipient,
            protocol.programmable_logic_base,
            vault_id,
          ),
        }
    }
  let factory_sep_ok =
    when factory_policy is {
      None -> True
      Some(fp) -> fp != vault_id
    }
  let underlying_sep_ok =
    when terms.underlying is {
      Ada -> True
      NativeAsset { policy: u_pol, .. } -> {
        let not_share =
          when terms.share_profile is {
            Cip68Default { .. } -> True
            Cip113Programmable { share_policy, .. } -> u_pol != share_policy
          }
        let not_factory =
          when factory_policy is {
            None -> True
            Some(fp) -> u_pol != fp
          }
        u_pol != vault_id && not_share && not_factory
      }
    }
  let backing_ok =
    when terms.max_backing is {
      None -> True
      Some(cap) -> math.valid_uqty(cap)
    }
  let desc_ok =
    when terms.descriptor_hash is {
      None -> True
      Some(h) -> auth.valid_hash32(h)
    }
  let has_sync =
    auth.has_bit(terms.execution_modes, constants.mode_sync_entry) || auth.has_bit(
      terms.execution_modes,
      constants.mode_sync_exit,
    )
  let has_async =
    auth.has_bit(terms.execution_modes, constants.mode_async_entry) || auth.has_bit(
      terms.execution_modes,
      constants.mode_async_exit,
    )
  let sync_bind_ok = !has_sync || modules.sync_logic != None
  let max_batch_ok =
    terms.max_batch >= 1 && terms.max_batch <= constants.max_batch_hard_cap
  let async_bind_ok =
    if has_async {
      and {
        modules.batch_logic != None,
        modules.claim_script != None,
        terms.max_request_ttl_ms > 0 && terms.max_request_ttl_ms <= constants.posix_ms_max,
      }
    } else {
      terms.max_request_ttl_ms >= 0 && terms.max_request_ttl_ms <= constants.posix_ms_max
    }
  let accounting_ok =
    when terms.accounting_profile is {
      DirectCustody -> True
      ManagedVault {
        valuation_validator,
        max_valuation_age_ms,
        max_nav_deviation_bps,
        allowed_adapters,
      } -> {
        let n_adapters = list.length(allowed_adapters)
        and {
          auth.valid_hash28(valuation_validator),
          max_valuation_age_ms > 0 && max_valuation_age_ms <= constants.posix_ms_max,
          max_nav_deviation_bps >= 0 && max_nav_deviation_bps <= constants.max_entry_exit_bps,
          max_nav_deviation_bps == 0 || gov.admin != None,
          n_adapters <= constants.max_position_slots,
          list.length(list.unique(allowed_adapters)) == n_adapters,
          list.all(allowed_adapters, auth.valid_hash28),
          modules.managed_logic != None,
          gov.manager != None,
        }
      }
    }
  let settlers = decode_settlers(terms.settlers)
  let epoch_ok =
    when modules.epoch_logic is {
      None ->
        terms.epoch_drain_timeout_ms >= 0 && terms.epoch_drain_timeout_ms <= constants.posix_ms_max
      Some(_) ->
        and {
          has_async,
          when settlers is {
            AllowlistedSettlers { .. } -> True
            OpenAnySettler -> False
          },
          terms.epoch_drain_timeout_ms > 0,
          terms.epoch_drain_timeout_ms <= terms.max_request_ttl_ms,
        }
    }
  let mgmt_ttl_ok =
    terms.max_tx_validity_ms >= 0 && terms.max_tx_validity_ms <= constants.posix_ms_max && (
      terms.fees.management_bps == 0 || terms.max_tx_validity_ms > 0
    )
  and {
    auth.valid_hash32(terms.network_domain),
    valid_asset(terms.underlying),
    cip113_u_ok,
    share_cip113_fee_ok,
    factory_sep_ok,
    underlying_sep_ok,
    valid_share_profile(terms.share_profile),
    stake_ok,
    math.valid_uqty_pos(terms.virtual_shares),
    math.valid_uqty_pos(terms.virtual_assets),
    backing_ok,
    valid_fee_schedule(terms.fees),
    valid_settler_policy(settlers),
    auth.valid_execution_modes(terms.execution_modes),
    valid_module_set(modules),
    valid_governance(gov),
    sync_bind_ok,
    max_batch_ok,
    async_bind_ok,
    accounting_ok,
    epoch_ok,
    mgmt_ttl_ok,
    math.valid_uqty(terms.min_partial_remainder),
    desc_ok,
  }
}

/// Verify immutable fields cannot be mutated on `ProposeUpdate` / `ExecuteUpdate` (`CVS-CORE §7.2`).
pub fn immutable_fields_preserved(
  old_terms: VaultTerms,
  new_terms: VaultTerms,
  old_modules: ModuleSet,
  new_modules: ModuleSet,
) -> Bool {
  and {
    new_terms.network_domain == old_terms.network_domain,
    new_terms.underlying == old_terms.underlying,
    new_terms.underlying_cip113 == old_terms.underlying_cip113,
    new_terms.share_profile == old_terms.share_profile,
    new_terms.virtual_shares == old_terms.virtual_shares,
    new_terms.virtual_assets == old_terms.virtual_assets,
    new_modules.metadata_guard == old_modules.metadata_guard,
    new_modules.request_guard == old_modules.request_guard,
    new_modules.claim_script == old_modules.claim_script,
  }
}

/// Verify `proposed_modules_d` matches an active `ApprovedTemplate` in `RegistryDatum` referenced read-only
/// (enforces Conway PV10 mutual exclusion: `RegistryDatum` MUST NOT also be spent in `tx.inputs`!).
pub fn verify_factory_active_template(
  tx: Transaction,
  factory_policy: PolicyId,
  proposed_modules_d: Data,
) -> Bool {
  expect
    !list.any(
      tx.inputs,
      fn(i) {
        cardano_qty(i.output.value, factory_policy, constants.token_registry) == 1
      },
    )
  expect [reg_in] =
    list.filter(
      tx.reference_inputs,
      fn(i) {
        cardano_qty(i.output.value, factory_policy, constants.token_registry) == 1
      },
    )
  expect InlineDatum(raw) = reg_in.output.datum
  let Pair(tag, fields) = builtin.un_constr_data(raw)
  expect tag == tag_registry_datum
  expect [m_d, v_d, fp_d, _adm, _dep, tmpls_d, _uri] = fields
  let magic_d: Data = constants.magic
  let ver_d: Data = constants.wire_version
  let fp_exp: Data = factory_policy
  let true_d: Data = True
  and {
    m_d == magic_d,
    v_d == ver_d,
    fp_d == fp_exp,
    list.any(
      builtin.un_list_data(tmpls_d),
      fn(t_raw) {
        let Pair(t_tag, t_fields) = builtin.un_constr_data(t_raw)
        expect t_tag == 0
        expect [_ver, mods_d, active_d] = t_fields
        active_d == true_d && mods_d == proposed_modules_d
      },
    ),
  }
}

fn cardano_qty(
  val: cardano_assets.Value,
  pol: PolicyId,
  name: ByteArray,
) -> Int {
  cardano_assets.quantity_of(val, pol, name)
}
