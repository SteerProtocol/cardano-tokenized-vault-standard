/// Global unparameterized thin spend guard for `StateDatum` UTxOs (`CVS-CORE §2.1`).
/// Enforces Role-Before-Datum dispatch, Conway PV10 strict mutual exclusion between `inputs` & `reference_inputs`,
/// enumerates strictly the 6 state-operating logic modules, and binds `fields[2] == vault_id && fields[3] == own_out_ref`.

use aiken/builtin
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Input, OutputReference, Transaction}
use cvs/auth
use cvs/constants
use cvs/types.{DelegateToLogic, GuardRedeemer, ModuleSet}

validator state_guard {
  spend(
    _datum: Option<Data>,
    redeemer: GuardRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect DelegateToLogic { logic_script } = redeemer
    let own_in = auth.find_input(tx, own_ref)
    expect Script(own_hash) = own_in.output.address.payment_credential
    // Partial projection of StateDatum header [magic, wire_version, vault_id, ...]
    expect InlineDatum(state_raw) = own_in.output.datum
    let Pair(st_tag, st_fields) = builtin.un_constr_data(state_raw)
    expect st_tag == 1
    expect [m_d, v_d, vid_d, ..] = st_fields
    expect magic: ByteArray = m_d
    expect ver: Int = v_d
    expect magic == constants.magic && ver == constants.wire_version
    expect vault_id: PolicyId = vid_d
    // Role-Before-Datum: verify singleton 1 (vault_id, "STATE") beacon on spent input
    expect
      assets.quantity_of(own_in.output.value, vault_id, constants.token_state) == 1
    // Conway PV10 strict mutual exclusion: ConfigDatum MUST appear exclusively in reference_inputs OR inputs!
    let has_config =
      fn(i: Input) {
        assets.quantity_of(i.output.value, vault_id, constants.token_config) == 1
      }
    let ref_cfgs = list.filter(tx.reference_inputs, has_config)
    let spent_cfgs = list.filter(tx.inputs, has_config)
    let (cfg_in, config_was_spent) =
      when (ref_cfgs, spent_cfgs) is {
        ([single], []) -> (single, False)
        ([], [single]) -> (single, True)
        _ -> fail @"CONFIG must appear exclusively in reference_inputs OR inputs"
      }
    // Partial projection of ConfigDatum [magic, ver, vault_id, ..., modules@7]
    expect InlineDatum(cfg_raw) = cfg_in.output.datum
    let Pair(cfg_tag, cfg_fields) = builtin.un_constr_data(cfg_raw)
    expect cfg_tag == 0
    expect [cm_d, cv_d, cvid_d, ..] = cfg_fields
    expect cm: ByteArray = cm_d
    expect cv: Int = cv_d
    expect cvid: PolicyId = cvid_d
    expect cm == constants.magic && cv == constants.wire_version && cvid == vault_id
    expect Some(mods_d) = list.at(cfg_fields, 7)
    expect modules: ModuleSet = mods_d
    expect
      cfg_in.output.address.payment_credential == Script(modules.config_guard)
    expect modules.state_guard == own_hash
    // Enumerate strictly the state-operating logic modules (NEVER claim_script!):
    // When ConfigDatum is spent (ExecuteUpdate / FinalizeClose), ONLY `lifecycle_logic` is allowed!
    let module_authorized =
      if config_was_spent {
        logic_script == modules.lifecycle_logic
      } else {
        or {
          logic_script == modules.admin_logic,
          modules.sync_logic == Some(logic_script),
          modules.batch_logic == Some(logic_script),
          modules.managed_logic == Some(logic_script),
          modules.epoch_logic == Some(logic_script),
        }
      }
    expect module_authorized
    // Mandatory 1-to-1 anti-hijack binding to uniform logic redeemer prefix
    let raw_logic = auth.withdraw_zero_redeemer(tx, logic_script)
    let (bound_vid, bound_ref) = auth.logic_redeemer_binding(raw_logic)
    bound_vid == vault_id && bound_ref == own_ref
  }

  else(_) {
    fail
  }
}
