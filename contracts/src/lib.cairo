// A deliberately small, local-only token fixture; not production ERC-20.
#[starknet::interface]
trait IReplayToken<T> {
    fn balance_of(self: @T, account: starknet::ContractAddress) -> u128;
    fn allowance(
        self: @T, owner: starknet::ContractAddress, spender: starknet::ContractAddress,
    ) -> u128;
    fn total_supply(self: @T) -> u128;
    fn approve(ref self: T, spender: starknet::ContractAddress, amount: u128);
    fn transfer(ref self: T, to: starknet::ContractAddress, amount: u128);
    fn transfer_from(
        ref self: T, from: starknet::ContractAddress, to: starknet::ContractAddress, amount: u128,
    );
    fn migrate(
        ref self: T,
        owner: starknet::ContractAddress,
        spender: starknet::ContractAddress,
        copy_allowance: bool,
    );
}

#[starknet::contract]
mod ReplayToken {
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_caller_address};
    #[storage]
    struct Storage {
        admin: ContractAddress,
        new_layout: bool,
        balances_v1: Map<ContractAddress, u128>,
        allowances_v1: Map<(ContractAddress, ContractAddress), u128>,
        balances_v2: Map<ContractAddress, u128>,
        allowances_v2: Map<(ContractAddress, ContractAddress), u128>,
        supply: u128,
    }
    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        Transfer: Transfer,
        Approval: Approval,
    }
    #[derive(Drop, starknet::Event)]
    struct Transfer {
        #[key]
        from: ContractAddress,
        #[key]
        to: ContractAddress,
        amount: u128,
    }
    #[derive(Drop, starknet::Event)]
    struct Approval {
        #[key]
        owner: ContractAddress,
        #[key]
        spender: ContractAddress,
        amount: u128,
    }

    #[constructor]
    fn constructor(ref self: ContractState, owner: ContractAddress) {
        self.admin.write(owner);
        self.balances_v1.write(owner, 100);
        self.supply.write(100);
    }
    fn set_balance(ref self: ContractState, who: ContractAddress, value: u128) {
        if self.new_layout.read() {
            self.balances_v2.write(who, value);
        } else {
            self.balances_v1.write(who, value);
        }
    }
    fn set_allowance(
        ref self: ContractState, owner: ContractAddress, spender: ContractAddress, value: u128,
    ) {
        if self.new_layout.read() {
            self.allowances_v2.write((owner, spender), value);
        } else {
            self.allowances_v1.write((owner, spender), value);
        }
    }
    fn move_balance(
        ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u128,
    ) {
        let current = self.balance_of(from);
        assert(current >= amount, 'BALANCE');
        set_balance(ref self, from, current - amount);
        let recipient_balance = self.balance_of(to);
        set_balance(ref self, to, recipient_balance + amount);
        self.emit(Transfer { from, to, amount });
    }
    #[abi(embed_v0)]
    impl ReplayTokenImpl of super::IReplayToken<ContractState> {
        fn balance_of(self: @ContractState, account: ContractAddress) -> u128 {
            if self.new_layout.read() {
                self.balances_v2.read(account)
            } else {
                self.balances_v1.read(account)
            }
        }
        fn allowance(
            self: @ContractState, owner: ContractAddress, spender: ContractAddress,
        ) -> u128 {
            if self.new_layout.read() {
                self.allowances_v2.read((owner, spender))
            } else {
                self.allowances_v1.read((owner, spender))
            }
        }
        fn total_supply(self: @ContractState) -> u128 {
            self.supply.read()
        }
        fn approve(ref self: ContractState, spender: ContractAddress, amount: u128) {
            let owner = get_caller_address();
            set_allowance(ref self, owner, spender, amount);
            self.emit(Approval { owner, spender, amount });
        }
        fn transfer(ref self: ContractState, to: ContractAddress, amount: u128) {
            move_balance(ref self, get_caller_address(), to, amount);
        }
        fn transfer_from(
            ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u128,
        ) {
            let spender = get_caller_address();
            let approved = self.allowance(from, spender);
            assert(approved >= amount, 'ALLOWANCE');
            set_allowance(ref self, from, spender, approved - amount);
            move_balance(ref self, from, to, amount);
        }
        fn migrate(
            ref self: ContractState,
            owner: ContractAddress,
            spender: ContractAddress,
            copy_allowance: bool,
        ) {
            assert(get_caller_address() == self.admin.read(), 'ADMIN');
            assert(!self.new_layout.read(), 'ALREADY_MIGRATED');
            // The fixture constructs only this holder and allowance before its checkpoint.
            self.balances_v2.write(owner, self.balances_v1.read(owner));
            if copy_allowance {
                self
                    .allowances_v2
                    .write((owner, spender), self.allowances_v1.read((owner, spender)));
            }
            self.new_layout.write(true);
        }
    }
}
