export interface ResourceImpact {
    readonly timeComplexity?: string;
    readonly spaceComplexity?: string;
    readonly cpu?: string;
    readonly memory?: string;
    readonly network?: string;
    readonly disk?: string;
    readonly database?: string;
}