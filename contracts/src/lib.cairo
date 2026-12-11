//! Local-only fixtures for rehearsing a storage-layout migration through a class
//! upgrade. `TokenV1` stores balances and allowances in its original layout; upgrading
//! it to `TokenV2` (via `replace_class_syscall`) switches reads and writes to a new
//! layout, and admin-only migration entrypoints move the old entries across.
//! These are deliberately small test fixtures, not production ERC-20s.

pub mod token_v1;
pub mod token_v2;

use starknet::{ClassHash, ContractAddress};

/// The token behaviour both versions share; StateReplay compares it across the upgrade.
#[starknet::interface]
pub trait IToken<T> {
    fn balance_of(self: @T, account: ContractAddress) -> u128;
    fn allowance(self: @T, owner: ContractAddress, spender: ContractAddress) -> u128;
    fn total_supply(self: @T) -> u128;
    fn approve(ref self: T, spender: ContractAddress, amount: u128);
    fn transfer(ref self: T, to: ContractAddress, amount: u128);
    fn transfer_from(ref self: T, from: ContractAddress, to: ContractAddress, amount: u128);
}

/// Added in V2: V1 has no such entrypoint, so reading it there reverts.
#[starknet::interface]
pub trait IVersioned<T> {
    fn version(self: @T) -> felt252;
}

#[starknet::interface]
pub trait IUpgradeable<T> {
    /// Replaces the contract's class; storage is kept as is. Admin only.
    fn upgrade(ref self: T, new_class_hash: ClassHash);
}

/// Moves entries from the V1 layout to the V2 layout. Admin only and idempotent:
/// a moved entry is cleared from the old layout, so running a step twice is harmless.
#[starknet::interface]
pub trait IMigration<T> {
    fn migrate_balances(ref self: T, holders: Span<ContractAddress>);
    fn migrate_allowances(ref self: T, pairs: Span<(ContractAddress, ContractAddress)>);
}

pub mod errors {
    pub const ADMIN: felt252 = 'ADMIN';
    pub const ALLOWANCE: felt252 = 'ALLOWANCE';
    pub const BALANCE: felt252 = 'BALANCE';
}
