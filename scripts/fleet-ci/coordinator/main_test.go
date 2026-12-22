package main

import (
	"encoding/json"
	"testing"
)

func TestPoolsTakeEveryLimitFromTheSharedFile(t *testing.T) {
	var limits map[string]int
	if err := json.Unmarshal(slotLimits, &limits); err != nil {
		t.Fatal(err)
	}
	pools := (config{}).pools()
	if len(limits) != len(pools) {
		t.Fatalf("slots.json names %v, want exactly the %d pools", limits, len(pools))
	}
	for _, p := range pools {
		if p.limit <= 0 || p.limit != limits[p.label] {
			t.Fatalf("%s has %d slots, slots.json says %d", p.label, p.limit, limits[p.label])
		}
	}
}
