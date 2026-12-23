import Action from './Action.js';

export default interface ActionGroup {
    oid: string;
    label: string;
    actions: Action[];
    metadata: string;
}