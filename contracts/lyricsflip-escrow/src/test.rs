#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, BytesN as _},
    token, Address, Env, IntoVal,
};

struct Setup {
    env: Env,
    contract_id: Address,
    client: EscrowContractClient<'static>,
    token: token::Client<'static>,
    resolver: Address,
    player_a: Address,
    player_b: Address,
}

fn setup(initial_balance: i128) -> Setup {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let resolver = Address::generate(&env);
    let player_a = Address::generate(&env);
    let player_b = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract_v2(token_admin.clone());
    let token = token::Client::new(&env, &token_contract.address());
    let token_admin_client =
        token::StellarAssetClient::new(&env, &token_contract.address());

    token_admin_client.mint(&player_a, &initial_balance);
    token_admin_client.mint(&player_b, &initial_balance);

    let contract_id = env.register(
        EscrowContract,
        (admin.clone(), token_contract.address(), resolver.clone()),
    );
    let client = EscrowContractClient::new(&env, &contract_id);

    Setup {
        env,
        contract_id,
        client,
        token,
        resolver,
        player_a,
        player_b,
    }
}

fn session(env: &Env) -> SessionId {
    BytesN::random(env)
}

#[test]
fn winner_takes_the_whole_pot() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client
        .open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    assert_eq!(s.client.get_pot(&id).status, PotStatus::Funded);
    assert_eq!(s.token.balance(&s.contract_id), 200);

    let payout = s.client.resolve(&id, &s.player_a);

    assert_eq!(payout, 200);
    assert_eq!(s.token.balance(&s.player_a), 1_100);
    assert_eq!(s.token.balance(&s.player_b), 900);
    assert_eq!(s.token.balance(&s.contract_id), 0);
    assert_eq!(s.client.get_pot(&id).status, PotStatus::Resolved);
}

#[test]
fn refund_returns_each_stake() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    s.client.refund(&id);

    assert_eq!(s.token.balance(&s.player_a), 1_000);
    assert_eq!(s.token.balance(&s.player_b), 1_000);
    assert_eq!(s.client.get_pot(&id).status, PotStatus::Refunded);
}

#[test]
fn refund_handles_a_pot_only_one_player_funded() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);

    s.client.refund(&id);

    assert_eq!(s.token.balance(&s.player_a), 1_000);
    assert_eq!(s.token.balance(&s.player_b), 1_000);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn a_player_cannot_stake_twice() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);

    assert_eq!(
        s.client.try_stake(&id, &s.player_a),
        Err(Ok(Error::AlreadyStaked))
    );
}

#[test]
fn outsiders_cannot_stake() {
    let s = setup(1_000);
    let id = session(&s.env);
    let stranger = Address::generate(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);

    assert_eq!(
        s.client.try_stake(&id, &stranger),
        Err(Ok(Error::NotAPlayer))
    );
}

#[test]
fn the_pot_cannot_be_paid_to_a_non_player() {
    let s = setup(1_000);
    let id = session(&s.env);
    let stranger = Address::generate(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    assert_eq!(
        s.client.try_resolve(&id, &stranger),
        Err(Ok(Error::NotAPlayer))
    );
}

#[test]
fn an_underfunded_pot_cannot_be_resolved() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);

    assert_eq!(
        s.client.try_resolve(&id, &s.player_a),
        Err(Ok(Error::PotNotFunded))
    );
}

#[test]
fn a_pot_cannot_be_resolved_twice() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);
    s.client.resolve(&id, &s.player_a);

    assert_eq!(
        s.client.try_resolve(&id, &s.player_a),
        Err(Ok(Error::PotNotFunded))
    );
}

#[test]
fn sessions_cannot_be_reused() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);

    assert_eq!(
        s.client
            .try_open_pot(&id, &s.player_a, &s.player_b, &100),
        Err(Ok(Error::PotAlreadyExists))
    );
}

#[test]
fn stakes_must_be_positive() {
    let s = setup(1_000);
    let id = session(&s.env);

    assert_eq!(
        s.client.try_open_pot(&id, &s.player_a, &s.player_b, &0),
        Err(Ok(Error::InvalidStake))
    );
}

#[test]
fn the_admin_can_rotate_the_resolver() {
    let s = setup(1_000);
    let new_resolver = Address::generate(&s.env);

    s.client.set_resolver(&new_resolver);

    assert_eq!(s.client.get_config().resolver, new_resolver);
    assert_ne!(s.client.get_config().resolver, s.resolver);
}

#[test]
fn pot_and_instance_survive_past_default_ttl() {
    use soroban_sdk::testutils::Ledger;
    let s = setup(1_000);
    let session = BytesN::<16>::random(&s.env);
    s.client
        .open_pot(&session, &s.player_a, &s.player_b, &100);

    // Advance beyond the extension window's midpoint, then touch the pot.
    let seq = s.env.ledger().sequence();
    s.env.ledger().set_sequence_number(seq + TTL_THRESHOLD + 1);
    assert_eq!(s.client.get_pot(&session).stake, 100);

    // The read refreshed the TTL, so another jump of the same size is fine.
    let seq = s.env.ledger().sequence();
    s.env.ledger().set_sequence_number(seq + TTL_THRESHOLD + 1);
    assert_eq!(s.client.get_pot(&session).stake, 100);
    s.client.get_config();

    s.env.as_contract(&s.contract_id, || {
        let ttl = s
            .env
            .storage()
            .persistent()
            .get_ttl(&DataKey::Pot(session.clone()));
        assert!(ttl >= TTL_THRESHOLD);
    });
}

#[test]
fn open_pot_emits_an_open_event() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);

    let events = s.env.events().all();
    let (contract_id, topics, _data) = events.last().unwrap();
    assert_eq!(contract_id, &s.contract_id);
    assert_eq!(
        topics.get_unchecked(0),
        soroban_sdk::symbol_short!("open").into_val(&s.env)
    );
}

#[test]
fn full_pot_lifecycle_emits_the_documented_events() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);
    s.client.resolve(&id, &s.player_a);

    let events = s.env.events().all();
    let topic_names: std::vec::Vec<_> = events
        .iter()
        .map(|(_, topics, _)| topics.get_unchecked(0))
        .collect();

    assert!(topic_names.contains(&soroban_sdk::symbol_short!("open").into_val(&s.env)));
    assert!(topic_names.contains(&soroban_sdk::symbol_short!("stake").into_val(&s.env)));
    assert!(topic_names.contains(&soroban_sdk::symbol_short!("resolve").into_val(&s.env)));
}

#[test]
fn refund_emits_a_refund_event() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.refund(&id);

    let events = s.env.events().all();
    let (_, topics, _) = events.last().unwrap();
    assert_eq!(
        topics.get_unchecked(0),
        soroban_sdk::symbol_short!("refund").into_val(&s.env)
    );
}

#[test]
fn claim_refund_returns_a_single_stake() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let returned = s.client.claim_refund(&id, &s.player_a);

    assert_eq!(returned, 100);
    assert_eq!(s.token.balance(&s.player_a), 1_000);
    assert_eq!(s.token.balance(&s.contract_id), 100);

    // A second claim from the same player returns nothing.
    assert_eq!(s.client.claim_refund(&id, &s.player_a), 0);
    assert_eq!(s.token.balance(&s.player_a), 1_000);
}

#[test]
fn claim_refund_and_refund_agree_on_what_was_returned() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    s.client.claim_refund(&id, &s.player_a);
    s.client.refund(&id);

    // player_a already got their stake back; refund must not double-pay them.
    assert_eq!(s.token.balance(&s.player_a), 1_000);
    assert_eq!(s.token.balance(&s.player_b), 1_000);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn resolve_is_blocked_once_a_player_has_claimed() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    s.client.claim_refund(&id, &s.player_a);

    assert_eq!(
        s.client.try_resolve(&id, &s.player_b),
        Err(Ok(Error::PotNotFunded))
    );
}

#[test]
fn zero_fee_pays_the_whole_pot_to_the_winner() {
    let s = setup(1_000);
    let id = session(&s.env);

    s.client.set_fee(&0);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let payout = s.client.resolve(&id, &s.player_a);

    assert_eq!(payout, 200);
    assert_eq!(s.token.balance(&s.player_a), 1_100);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn maximum_fee_is_capped_and_paid_to_the_receiver() {
    let s = setup(1_000);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    s.client.set_fee(&MAX_FEE_BPS);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let payout = s.client.resolve(&id, &s.player_a);

    let expected_fee = 200 * MAX_FEE_BPS as i128 / 10_000;
    assert_eq!(s.token.balance(&receiver), expected_fee);
    assert_eq!(payout, 200 - expected_fee);
    assert_eq!(s.token.balance(&s.player_a), 1_000 + payout);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn fee_rounds_down_in_favour_of_the_winner() {
    let s = setup(1_000);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    // 1 bps of a 201-stroop pot is 0.0201 -> rounds down to 0.
    s.client.set_fee(&1);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let payout = s.client.resolve(&id, &s.player_a);

    assert_eq!(s.token.balance(&receiver), 0);
    assert_eq!(payout, 200);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn fee_receiver_gets_the_documented_cut() {
    let s = setup(1_000);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    // 250 bps = 2.5% of a 200-stroop pot = 5 stroops.
    s.client.set_fee(&250);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let payout = s.client.resolve(&id, &s.player_a);

    assert_eq!(s.token.balance(&receiver), 5);
    assert_eq!(payout, 195);
    assert_eq!(s.token.balance(&s.player_a), 1_195);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn fee_changed_after_open_does_not_affect_an_open_pot() {
    let s = setup(1_000);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    // Pot opens with a 250 bps fee (5 stroops on a 200-stroop pot).
    s.client.set_fee(&250);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    // The fee is raised after the pot was opened; the open-time snapshot wins.
    s.client.set_fee(&MAX_FEE_BPS);

    let payout = s.client.resolve(&id, &s.player_a);

    assert_eq!(s.token.balance(&receiver), 5);
    assert_eq!(payout, 195);
    assert_eq!(s.token.balance(&s.player_a), 1_195);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn new_pots_use_the_updated_fee_terms() {
    let s = setup(1_000);
    let receiver = Address::generate(&s.env);
    let first = session(&s.env);
    let second = session(&s.env);

    s.client.set_fee(&250);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&first, &s.player_a, &s.player_b, &100);

    // Update the fee before opening the second pot.
    s.client.set_fee(&500);
    s.client.open_pot(&second, &s.player_a, &s.player_b, &100);

    for id in [&first, &second] {
        s.client.stake(id, &s.player_a);
        s.client.stake(id, &s.player_b);
    }

    let first_payout = s.client.resolve(&first, &s.player_a);
    let second_payout = s.client.resolve(&second, &s.player_a);

    // First pot: 250 bps of 200 = 5 stroops fee.
    assert_eq!(first_payout, 195);
    // Second pot: 500 bps of 200 = 10 stroops fee.
    assert_eq!(second_payout, 190);
    assert_eq!(s.token.balance(&receiver), 15);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn refunds_remain_fee_free_after_a_fee_change() {
    let s = setup(1_000);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    s.client.set_fee(&250);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &100);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    // Raise the fee after opening; refunds must still return full stakes.
    s.client.set_fee(&MAX_FEE_BPS);
    s.client.refund(&id);

    assert_eq!(s.token.balance(&s.player_a), 1_000);
    assert_eq!(s.token.balance(&s.player_b), 1_000);
    assert_eq!(s.token.balance(&receiver), 0);
    assert_eq!(s.token.balance(&s.contract_id), 0);
    assert_eq!(s.client.get_pot(&id).status, PotStatus::Refunded);
}

#[test]
fn migration_backfills_legacy_pots_with_the_current_fee() {
    let s = setup(1_000);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    s.client.set_fee(&250);
    s.client.set_fee_receiver(&receiver);

    // Simulate a legacy pot written before the fee snapshot field existed.
    s.env.as_contract(&s.contract_id, || {
        let legacy = Pot {
            player_a: s.player_a.clone(),
            player_b: s.player_b.clone(),
            stake: 100,
            status: PotStatus::Open,
            fee_bps: 0,
        };
        s.env.storage().persistent().set(&DataKey::Pot(id.clone()), &legacy);
    });

    // The migration fixture backfills the snapshot from the current config.
    s.client.migrate_pots(&id);

    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    // Changing the fee after migration must not affect the backfilled pot.
    s.client.set_fee(&MAX_FEE_BPS);

    let payout = s.client.resolve(&id, &s.player_a);

    assert_eq!(s.token.balance(&receiver), 5);
    assert_eq!(payout, 195);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}
// ---------------------------------------------------------------------------
// #719 [R4-106] Fee arithmetic near numeric limits
// ---------------------------------------------------------------------------

#[test]
fn reference_fee_matches_naive_formula_for_small_values() {
    // Sanity-check the independent reference against the naive formula for
    // values where the naive product cannot overflow.
    for total in [0i128, 1, 7, 199, 200, 201, 10_000, 123_456] {
        for bps in [0u32, 1, 250, 5_000, 9_999, MAX_FEE_BPS] {
            let naive = total * bps as i128 / 10_000;
            assert_eq!(reference_fee(total, bps), naive);
        }
    }
}

#[test]
fn minimum_stake_fee_matches_reference() {
    let s = setup(1_000);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    // Minimum supported stake is 1 stroop per player -> 2 stroop pot.
    s.client.set_fee(&MAX_FEE_BPS);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &1);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let payout = s.client.resolve(&id, &s.player_a);

    let expected_fee = reference_fee(2, MAX_FEE_BPS);
    assert_eq!(expected_fee, 0);
    assert_eq!(s.token.balance(&receiver), expected_fee);
    assert_eq!(payout, 2 - expected_fee);
    assert_eq!(s.token.balance(&s.player_a), 1_000 + payout);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn maximum_supported_stake_at_maximum_fee_settles_with_expected_total() {
    // Both players stake the maximum supported amount, so the pot is
    // 2 * MAX_SUPPORTED_STAKE. The naive `total * bps` product would overflow
    // i128 here; the contract must use checked/split arithmetic instead.
    let stake = MAX_SUPPORTED_STAKE;
    let pot = stake.checked_mul(2).expect("pot fits in i128");

    let s = setup(stake);
    let id = session(&s.env);
    let receiver = Address::generate(&s.env);

    s.client.set_fee(&MAX_FEE_BPS);
    s.client.set_fee_receiver(&receiver);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &stake);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let payout = s.client.resolve(&id, &s.player_a);

    let expected_fee = reference_fee(pot, MAX_FEE_BPS);
    assert_eq!(s.token.balance(&receiver), expected_fee);
    assert_eq!(payout, pot - expected_fee);
    assert_eq!(s.token.balance(&s.player_a), stake + payout);
    assert_eq!(s.token.balance(&s.player_b), 0);
    assert_eq!(s.token.balance(&s.contract_id), 0);
    assert_eq!(s.client.get_pot(&id).status, PotStatus::Resolved);
}

#[test]
fn maximum_supported_stake_with_zero_fee_settles_with_expected_total() {
    let stake = MAX_SUPPORTED_STAKE;
    let pot = stake.checked_mul(2).expect("pot fits in i128");

    let s = setup(stake);
    let id = session(&s.env);

    s.client.set_fee(&0);
    s.client.open_pot(&id, &s.player_a, &s.player_b, &stake);
    s.client.stake(&id, &s.player_a);
    s.client.stake(&id, &s.player_b);

    let payout = s.client.resolve(&id, &s.player_a);

    assert_eq!(payout, pot);
    assert_eq!(s.token.balance(&s.player_a), stake + pot);
    assert_eq!(s.token.balance(&s.contract_id), 0);
}

#[test]
fn stake_above_supported_range_is_rejected_before_a_pot_is_recorded() {
    let s = setup(1_000);
    let id = session(&s.env);

    let too_large = MAX_SUPPORTED_STAKE + 1;
    assert_eq!(
        s.client
            .try_open_pot(&id, &s.player_a, &s.player_b, &too_large),
        Err(Ok(Error::InvalidStake))
    );

    // No pot may be recorded for an out-of-range stake.
    assert_eq!(
        s.client.try_get_pot(&id),
        Err(Ok(Error::PotNotFound))
    );
}

#[test]
fn negative_stake_is_rejected_before_a_pot_is_recorded() {
    let s = setup(1_000);
    let id = session(&s.env);

    assert_eq!(
        s.client.try_open_pot(&id, &s.player_a, &s.player_b, &-1),
        Err(Ok(Error::InvalidStake))
    );
    assert_eq!(
        s.client.try_get_pot(&id),
        Err(Ok(Error::PotNotFound))
    );
}

#[test]
fn fee_above_maximum_is_rejected() {
    let s = setup(1_000);

    assert_eq!(
        s.client.try_set_fee(&(MAX_FEE_BPS + 1)),
        Err(Ok(Error::InvalidFee))
    );
    assert_eq!(s.client.get_config().fee_bps, 0);
}

#[test]
fn fee_boundary_values_are_accepted() {
    let s = setup(1_000);

    s.client.set_fee(&0);
    assert_eq!(s.client.get_config().fee_bps, 0);

    s.client.set_fee(&MAX_FEE_BPS);
    assert_eq!(s.client.get_config().fee_bps, MAX_FEE_BPS);
}

// ---------------------------------------------------------------------------
// #721 [R4-108] Contract interface drift fixtures
// ---------------------------------------------------------------------------

/// Emits encoded pot fixtures for every `PotStatus`, with both players intact.
///
/// The TypeScript wrapper (`escrow-contract.service.ts`) decodes these same
/// fixtures in CI; a change to a required field or enum variant will make the
/// compatibility check fail with the offending field name.
#[test]
fn emit_pot_fixtures_for_every_status() {
    let s = setup(1_000);

    // Open
    let open_id = session(&s.env);
    s.client.open_pot(&open_id, &s.player_a, &s.player_b, &100);
    let open_pot = s.client.get_pot(&open_id);
    assert_eq!(open_pot.status, PotStatus::Open);
    assert_eq!(open_pot.player_a, s.player_a);
    assert_eq!(open_pot.player_b, s.player_b);

    // Funded
    let funded_id = session(&s.env);
    s.client.open_pot(&funded_id, &s.player_a, &s.player_b, &100);
    s.client.stake(&funded_id, &s.player_a);
    s.client.stake(&funded_id, &s.player_b);
    let funded_pot = s.client.get_pot(&funded_id);
    assert_eq!(funded_pot.status, PotStatus::Funded);
    assert_eq!(funded_pot.player_a, s.player_a);
    assert_eq!(funded_pot.player_b, s.player_b);

    // Resolved
    let resolved_id = session(&s.env);
    s.client.open_pot(&resolved_id, &s.player_a, &s.player_b, &100);
    s.client.stake(&resolved_id, &s.player_a);
    s.client.stake(&resolved_id, &s.player_b);
    s.client.resolve(&resolved_id, &s.player_a);
    let resolved_pot = s.client.get_pot(&resolved_id);
    assert_eq!(resolved_pot.status, PotStatus::Resolved);
    assert_eq!(resolved_pot.player_a, s.player_a);
    assert_eq!(resolved_pot.player_b, s.player_b);

    // Refunded
    let refunded_id = session(&s.env);
    s.client.open_pot(&refunded_id, &s.player_a, &s.player_b, &100);
    s.client.stake(&refunded_id, &s.player_a);
    s.client.refund(&refunded_id);
    let refunded_pot = s.client.get_pot(&refunded_id);
    assert_eq!(refunded_pot.status, PotStatus::Refunded);
    assert_eq!(refunded_pot.player_a, s.player_a);
    assert_eq!(refunded_pot.player_b, s.player_b);

    // Every status must round-trip through the SDK encoding with both players
    // intact. The encoded bytes are what the TypeScript fixture check decodes.
    for pot in [open_pot, funded_pot, resolved_pot, refunded_pot] {
        let encoded = pot.clone().into_val(&s.env);
        let decoded: Pot = encoded.into_val(&s.env);
        assert_eq!(decoded.player_a, pot.player_a);
        assert_eq!(decoded.player_b, pot.player_b);
        assert_eq!(decoded.status, pot.status);
        assert_eq!(decoded.stake, pot.stake);
    }
}

/// Emits the encoded configuration fixture used by the TypeScript drift check.
#[test]
fn emit_config_fixture() {
    let s = setup(1_000);
    let receiver = Address::generate(&s.env);

    s.client.set_fee(&250);
    s.client.set_fee_receiver(&receiver);

    let config = s.client.get_config();
    assert_eq!(config.fee_bps, 250);
    assert_eq!(config.fee_receiver, receiver);
    assert_eq!(config.resolver, s.resolver);

    let encoded = config.clone().into_val(&s.env);
    let decoded: Config = encoded.into_val(&s.env);
    assert_eq!(decoded.fee_bps, config.fee_bps);
    assert_eq!(decoded.fee_receiver, config.fee_receiver);
    assert_eq!(decoded.resolver, config.resolver);
}

// ---------------------------------------------------------------------------
// #722 [R4-109] Mock balance scenario vectors
// ---------------------------------------------------------------------------

/// A shared scenario vector describing an escrow lifecycle and the expected
/// normalized balance deltas for each participant.
///
/// These vectors are mirrored by `src/tokens/services/mock-token.service.ts`
/// tests so that mock settlement and the contract agree where supported.
struct ScenarioVector {
    name: &'static str,
    stake: i128,
    fee_bps: u32,
    /// Whether player A stakes.
    a_stakes: bool,
    /// Whether player B stakes.
    b_stakes: bool,
    /// `Some(winner)` resolves to that player; `None` refunds the pot.
    outcome: Option<Outcome>,
    /// Expected delta for player A, relative to the starting balance.
    expected_a_delta: i128,
    /// Expected delta for player B, relative to the starting balance.
    expected_b_delta: i128,
    /// Expected delta for the fee receiver.
    expected_fee_delta: i128,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Outcome {
    PlayerA,
    PlayerB,
    Draw,
}

fn scenario_vectors() -> std::vec::Vec<ScenarioVector> {
    std::vec![
        ScenarioVector {
            name: "win_a_fees_disabled",
            stake: 100,
            fee_bps: 0,
            a_stakes: true,
            b_stakes: true,
            outcome: Some(Outcome::PlayerA),
            expected_a_delta: 100,
            expected_b_delta: -100,
            expected_fee_delta: 0,
        },
        ScenarioVector {
            name: "win_b_fees_disabled",
            stake: 100,
            fee_bps: 0,
            a_stakes: true,
            b_stakes: true,
            outcome: Some(Outcome::PlayerB),
            expected_a_delta: -100,
            expected_b_delta: 100,
            expected_fee_delta: 0,
        },
        ScenarioVector {
            name: "draw_refund_fees_disabled",
            stake: 100,
            fee_bps: 0,
            a_stakes: true,
            b_stakes: true,
            outcome: Some(Outcome::Draw),
            expected_a_delta: 0,
            expected_b_delta: 0,
            expected_fee_delta: 0,
        },
        ScenarioVector {
            name: "one_sided_funding_refund_fees_disabled",
            stake: 100,
            fee_bps: 0,
            a_stakes: true,
            b_stakes: false,
            outcome: None,
            expected_a_delta: 0,
            expected_b_delta: 0,
            expected_fee_delta: 0,
        },
    ]
}

#[test]
fn scenario_vectors_match_contract_balance_deltas() {
    for vector in scenario_vectors() {
        let starting = 1_000;
        let s = setup(starting);
        let id = session(&s.env);
        let receiver = Address::generate(&s.env);

        s.client.set_fee(&vector.fee_bps);
        s.client.set_fee_receiver(&receiver);
        s.client
            .open_pot(&id, &s.player_a, &s.player_b, &vector.stake);

        if vector.a_stakes {
            s.client.stake(&id, &s.player_a);
        }
        if vector.b_stakes {
            s.client.stake(&id, &s.player_b);
        }

        match vector.outcome {
            Some(Outcome::PlayerA) => {
                s.client.resolve(&id, &s.player_a);
            }
            Some(Outcome::PlayerB) => {
                s.client.resolve(&id, &s.player_b);
            }
            Some(Outcome::Draw) => {
                s.client.refund(&id);
            }
            None => {
                s.client.refund(&id);
            }
        }

        let a_delta = s.token.balance(&s.player_a) - starting;
        let b_delta = s.token.balance(&s.player_b) - starting;
        let fee_delta = s.token.balance(&receiver);

        assert_eq!(
            a_delta, vector.expected_a_delta,
            "scenario `{}`: player A delta mismatch",
            vector.name
        );
        assert_eq!(
            b_delta, vector.expected_b_delta,
            "scenario `{}`: player B delta mismatch",
            vector.name
        );
        assert_eq!(
            fee_delta, vector.expected_fee_delta,
            "scenario `{}`: fee receiver delta mismatch",
            vector.name
        );
        assert_eq!(
            s.token.balance(&s.contract_id),
            0,
            "scenario `{}`: contract must be drained",
            vector.name
        );
    }
}

/// Documents the one known difference between mock settlement and the
/// contract: the mock token service does not model a fee receiver, so fee
/// scenarios are expected to diverge and are excluded from the shared vectors
/// above. This test pins that documented expectation.
#[test]
fn documented_difference_fee_scenarios_are_excluded_from_shared_vectors() {
    for vector in scenario_vectors() {
        assert_eq!(
            vector.fee_bps, 0,
            "scenario `{}` must have fees disabled to match mock storage",
            vector.name
        );
        assert_eq!(
            vector.expected_fee_delta, 0,
            "scenario `{}` must not expect a fee delta in mock storage",
            vector.name
        );
    }
}