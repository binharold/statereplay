/// The original token: balances and allowances live in `balances` and `allowances`.
#[starknet::contract]
pub mod TokenV1 {
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::syscalls::replace_class_syscall;
    use starknet::{ClassHash, ContractAddress, SyscallResultTrait, get_caller_address};
    use crate::errors;

    #[storage]
    struct Storage {
        admin: ContractAddress,
        supply: u128,
        balances: Map<ContractAddress, u128>,
        allowances: Map<(ContractAddress, ContractAddress), u128>,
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

    #[constructor]
    fn constructor(ref self: ContractState, admin: ContractAddress, initial_supply: u128) {
        self.admin.write(admin);
        self.supply.write(initial_supply);
        self.balances.write(admin, initial_supply);
    }

    #[abi(embed_v0)]
    impl TokenImpl of crate::IToken<ContractState> {
        fn balance_of(self: @ContractState, account: ContractAddress) -> u128 {
            self.balances.read(account)
        }

        fn allowance(
            self: @ContractState, owner: ContractAddress, spender: ContractAddress,
        ) -> u128 {
            self.allowances.read((owner, spender))
        }

        fn total_supply(self: @ContractState) -> u128 {
            self.supply.read()
        }

        fn approve(ref self: ContractState, spender: ContractAddress, amount: u128) {
            let owner = get_caller_address();
            self.allowances.write((owner, spender), amount);
            self.emit(Approval { owner, spender, amount });
        }

        fn transfer(ref self: ContractState, to: ContractAddress, amount: u128) {
            self.move_balance(get_caller_address(), to, amount);
        }

        fn transfer_from(
            ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u128,
        ) {
            let spender = get_caller_address();
            let approved = self.allowances.read((from, spender));
            assert(approved >= amount, errors::ALLOWANCE);
            self.allowances.write((from, spender), approved - amount);
            self.move_balance(from, to, amount);
        }
    }

    #[abi(embed_v0)]
    impl UpgradeableImpl of crate::IUpgradeable<ContractState> {
        fn upgrade(ref self: ContractState, new_class_hash: ClassHash) {
            assert(get_caller_address() == self.admin.read(), errors::ADMIN);
            replace_class_syscall(new_class_hash).unwrap_syscall();
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        /// Debits first, then reads the recipient: a self-transfer leaves the balance as is.
        fn move_balance(
            ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u128,
        ) {
            let current = self.balances.read(from);
            assert(current >= amount, errors::BALANCE);
            self.balances.write(from, current - amount);
            self.balances.write(to, self.balances.read(to) + amount);
            self.emit(Transfer { from, to, amount });
        }
    }
}
