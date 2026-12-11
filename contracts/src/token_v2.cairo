/// The upgraded token: reads and writes `ledger` and `approvals`. The V1 maps are still
/// declared so the migration entrypoints can drain them; nothing else touches them.
#[starknet::contract]
pub mod TokenV2 {
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
    };
    use starknet::{ContractAddress, get_caller_address};
    use crate::errors;

    #[storage]
    struct Storage {
        admin: ContractAddress,
        supply: u128,
        /// V1 layout, drained by `migrate_balances`.
        balances: Map<ContractAddress, u128>,
        /// V1 layout, drained by `migrate_allowances`.
        allowances: Map<(ContractAddress, ContractAddress), u128>,
        ledger: Map<ContractAddress, u128>,
        approvals: Map<(ContractAddress, ContractAddress), u128>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Transfer: Transfer,
        Approval: Approval,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Transfer {
        #[key]
        pub from: ContractAddress,
        #[key]
        pub to: ContractAddress,
        pub amount: u128,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Approval {
        #[key]
        pub owner: ContractAddress,
        #[key]
        pub spender: ContractAddress,
        pub amount: u128,
    }

    #[abi(embed_v0)]
    impl TokenImpl of crate::IToken<ContractState> {
        fn balance_of(self: @ContractState, account: ContractAddress) -> u128 {
            self.ledger.read(account)
        }

        fn allowance(
            self: @ContractState, owner: ContractAddress, spender: ContractAddress,
        ) -> u128 {
            self.approvals.read((owner, spender))
        }

        fn total_supply(self: @ContractState) -> u128 {
            self.supply.read()
        }

        fn approve(ref self: ContractState, spender: ContractAddress, amount: u128) {
            let owner = get_caller_address();
            self.approvals.write((owner, spender), amount);
            self.emit(Approval { owner, spender, amount });
        }

        fn transfer(ref self: ContractState, to: ContractAddress, amount: u128) {
            self.move_balance(get_caller_address(), to, amount);
        }

        fn transfer_from(
            ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u128,
        ) {
            let spender = get_caller_address();
            let approved = self.approvals.read((from, spender));
            assert(approved >= amount, errors::ALLOWANCE);
            self.approvals.write((from, spender), approved - amount);
            self.move_balance(from, to, amount);
        }
    }

    #[abi(embed_v0)]
    impl VersionedImpl of crate::IVersioned<ContractState> {
        fn version(self: @ContractState) -> felt252 {
            2
        }
    }

    #[abi(embed_v0)]
    impl MigrationImpl of crate::IMigration<ContractState> {
        fn migrate_balances(ref self: ContractState, holders: Span<ContractAddress>) {
            self.assert_admin();
            for holder in holders {
                let holder = *holder;
                let legacy = self.balances.read(holder);
                if legacy != 0 {
                    self.ledger.write(holder, self.ledger.read(holder) + legacy);
                    self.balances.write(holder, 0);
                }
            }
        }

        fn migrate_allowances(
            ref self: ContractState, pairs: Span<(ContractAddress, ContractAddress)>,
        ) {
            self.assert_admin();
            for pair in pairs {
                let pair = *pair;
                let legacy = self.allowances.read(pair);
                if legacy != 0 {
                    self.approvals.write(pair, legacy);
                    self.allowances.write(pair, 0);
                }
            }
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn assert_admin(self: @ContractState) {
            assert(get_caller_address() == self.admin.read(), errors::ADMIN);
        }

        /// Debits first, then reads the recipient: a self-transfer leaves the balance as is.
        fn move_balance(
            ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u128,
        ) {
            let current = self.ledger.read(from);
            assert(current >= amount, errors::BALANCE);
            self.ledger.write(from, current - amount);
            self.ledger.write(to, self.ledger.read(to) + amount);
            self.emit(Transfer { from, to, amount });
        }
    }
}
